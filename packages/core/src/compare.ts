import type { Contract } from './contract.js'
import type { Event } from './events.js'
import {
  clusterFailures,
  countPaired,
  mcnemarExact,
  minimumDetectableDifference,
  pairedBootstrapInterval,
  pairedDifferenceInterval,
  reliabilityOfRuns,
  wilsonIntervalFromRate,
  outcomeOf,
  type ConfidenceInterval,
  type FailureClustering,
  type McNemarResult,
  type PairedCase,
  type PairCounts,
  type ReliabilityResult,
} from './metrics.js'
import { buildTimeline } from './timeline.js'
import { verify, type Verdict } from './verify.js'

/**
 * compare（R6）：两组运行对比（PLAN §9 R6 / §10 C / §11 / §11.5 四）。
 *
 * 输入是同一批 case 在两套配置（旧/新 Agent，或旧/新判分器）下的事件流。
 * 输出必须同时覆盖四个维度：
 * 1. 显著性：配对 McNemar 精确检验 + 配对差区间 + 最小可检出差异
 * 2. 保序性 / 区分度 / 反转（§11.5 四）：按 subject 比名次与分差
 * 3. 失败聚类：失败 case 按拦截 check / check 组合分组
 * 4. 判分器误差敏感性：可选 audit 上界，明确禁止外推（§11.5 三）
 *
 * 全部纯函数：不读文件、不调模型。
 */

export interface RunRecord {
  caseId: string
  events: Event[]
  /** 被评测主体（模型 / 版本 / 配置）；提供 ≥2 个主体时才能判断保序性与反转 */
  subject?: string
}

export interface AuditErrorBound {
  /** gold 集 false-pass 率的 Wilson 上界（仅作敏感性分析，不可外推） */
  falsePassUpper: number | null
  /** gold 集 false-kill 率的 Wilson 上界（仅作敏感性分析，不可外推） */
  falseKillUpper: number | null
}

export interface CompareOptions {
  contract: Contract
  alpha?: number
  power?: number
  audit?: AuditErrorBound
}

export interface SubjectScore {
  subject: string
  passed: number
  total: number
  passRate: number
}

export interface OrderVerdict {
  applicable: boolean
  reason?: string
  aScores: SubjectScore[]
  bScores: SubjectScore[]
  /** 所有主体两两名次是否保持不变 */
  orderPreserved: boolean | null
  marginA: number | null
  marginB: number | null
  marginShift: number | null
  classification: 'gap-unchanged' | 'margin-distorted' | 'reversal' | 'not-applicable'
}

export interface AuditSensitivity {
  provided: boolean
  errorUpper: number | null
  exceedsObservedDiff: boolean | null
  caveat: string
  classification: 'noise-below-diff' | 'gap-unchanged' | 'margin-distorted' | 'reversal' | 'annotated-single-subject' | 'not-provided'
}

export interface CaseComparison {
  id: string
  subject?: string
  a: 'pass' | 'fail' | 'inconclusive'
  b: 'pass' | 'fail' | 'inconclusive'
  aVerdict: Verdict
  bVerdict: Verdict
}

export interface CompareReport {
  n: number
  inconclusive: number
  missingIds: { inAOnly: string[]; inBOnly: string[] }
  passRateA: number
  passRateB: number
  /** B - A */
  diff: number
  wilsonA: [number, number] | null
  wilsonB: [number, number] | null
  paired: PairCounts
  regressions: string[]
  improvements: string[]
  mcnemar: McNemarResult
  diffCI: ConfidenceInterval | null
  minimumDetectableDifference: number | null
  sampleSufficient: boolean
  metricCI: ConfidenceInterval | null
  reliability: { a: ReliabilityResult | null; b: ReliabilityResult | null } | null
  failureClusters: { a: FailureClustering; b: FailureClustering }
  order: OrderVerdict
  auditSensitivity: AuditSensitivity
  decision: 'significant-improvement' | 'significant-regression' | 'no-significant-difference' | 'indeterminate'
  conclusionRisk: 'invalidated' | 'risk' | 'annotated' | 'clear'
  notes: string[]
  cases: CaseComparison[]
}

const AUDIT_CAVEAT = 'gold 集误差率只用于敏感性分析，禁止外推到真实分数（PLAN §11.5 三）'

function groupByCaseId(records: RunRecord[]): Map<string, RunRecord[]> {
  const map = new Map<string, RunRecord[]>()
  for (const r of records) {
    const list = map.get(r.caseId) ?? []
    list.push(r)
    map.set(r.caseId, list)
  }
  return map
}

/** 多份重复运行：全过才算通过；有 INCONCLUSIVE 就单列；否则失败 */
function aggregateOutcomes(verdicts: Verdict[]): 'pass' | 'fail' | 'inconclusive' {
  const outcomes = verdicts.map(outcomeOf)
  if (outcomes.some((o) => o === 'inconclusive')) return 'inconclusive'
  return outcomes.every((o) => o === 'pass') ? 'pass' : 'fail'
}

function failingChecksOf(verdict: Verdict): string[] {
  return verdict.checks.filter((c) => c.status === 'failed').map((c) => c.id)
}

function subjectScores(cases: { subject?: string; outcome: 'pass' | 'fail' | 'inconclusive' }[]): SubjectScore[] {
  const map = new Map<string, { passed: number; total: number }>()
  for (const c of cases) {
    if (c.subject === undefined || c.outcome === 'inconclusive') continue
    const entry = map.get(c.subject) ?? { passed: 0, total: 0 }
    entry.total++
    if (c.outcome === 'pass') entry.passed++
    map.set(c.subject, entry)
  }
  return [...map]
    .map(([subject, v]) => ({ subject, ...v, passRate: v.passed / v.total }))
    .sort((x, y) => x.subject.localeCompare(y.subject))
}

function verdictOrder(
  aCases: { subject?: string; outcome: 'pass' | 'fail' | 'inconclusive' }[],
  bCases: { subject?: string; outcome: 'pass' | 'fail' | 'inconclusive' }[],
  distortionThreshold: number,
): OrderVerdict {
  const aScores = subjectScores(aCases)
  const bScores = subjectScores(bCases)
  const aMap = new Map(aScores.map((s) => [s.subject, s.passRate]))
  const bMap = new Map(bScores.map((s) => [s.subject, s.passRate]))
  const shared = [...aMap.keys()].filter((s) => bMap.has(s)).sort()
  if (shared.length < 2) {
    return {
      applicable: false,
      reason: '少于 2 个可比较的 subject，保序性 / 区分度 / 反转不适用',
      aScores,
      bScores,
      orderPreserved: null,
      marginA: null,
      marginB: null,
      marginShift: null,
      classification: 'not-applicable',
    }
  }

  let reversed = false
  for (let i = 0; i < shared.length; i++) {
    for (let j = i + 1; j < shared.length; j++) {
      const s1 = shared[i]!
      const s2 = shared[j]!
      const da = (aMap.get(s1) ?? 0) - (aMap.get(s2) ?? 0)
      const db = (bMap.get(s1) ?? 0) - (bMap.get(s2) ?? 0)
      if (da * db < 0) reversed = true
    }
  }
  const topTwo = (m: Map<string, number>): number => {
    const values = shared.map((s) => m.get(s) ?? 0).sort((x, y) => y - x)
    return (values[0] ?? 0) - (values[1] ?? 0)
  }
  const marginA = topTwo(aMap)
  const marginB = topTwo(bMap)
  const marginShift = marginB - marginA
  const classification: OrderVerdict['classification'] = reversed
    ? 'reversal'
    : Math.abs(marginShift) >= distortionThreshold
      ? 'margin-distorted'
      : 'gap-unchanged'
  return {
    applicable: true,
    aScores,
    bScores,
    orderPreserved: !reversed,
    marginA,
    marginB,
    marginShift,
    classification,
  }
}

export function compareRuns(a: RunRecord[], b: RunRecord[], options: CompareOptions): CompareReport {
  const alpha = options.alpha ?? 0.05
  const power = options.power ?? 0.8
  const notes: string[] = []

  const aByCase = groupByCaseId(a)
  const bByCase = groupByCaseId(b)
  const allIds = [...new Set([...aByCase.keys(), ...bByCase.keys()])].sort()
  const inAOnly = allIds.filter((id) => aByCase.has(id) && !bByCase.has(id))
  const inBOnly = allIds.filter((id) => bByCase.has(id) && !aByCase.has(id))
  if (inAOnly.length > 0 || inBOnly.length > 0) {
    notes.push(`两组 case 集合不完全一致：仅 A 有 ${inAOnly.length}，仅 B 有 ${inBOnly.length}；未对齐的 case 不进入配对检验`)
  }

  const aSubjectCases: { subject?: string; outcome: 'pass' | 'fail' | 'inconclusive' }[] = []
  const bSubjectCases: { subject?: string; outcome: 'pass' | 'fail' | 'inconclusive' }[] = []
  const paired: PairedCase[] = []
  const cases: CaseComparison[] = []
  const failEntriesA: { id: string; failingChecks: string[] }[] = []
  const failEntriesB: { id: string; failingChecks: string[] }[] = []
  const aRuns: ('pass' | 'fail' | 'inconclusive')[][] = []
  const bRuns: ('pass' | 'fail' | 'inconclusive')[][] = []
  const metricPairs: { a: number; b: number }[] = []

  for (const id of allIds) {
    const ra = aByCase.get(id)
    const rb = bByCase.get(id)
    if (!ra || !rb) continue
    const verdictsA = ra.map((r) => verify(buildTimeline({ events: r.events, issues: [] }), options.contract))
    const verdictsB = rb.map((r) => verify(buildTimeline({ events: r.events, issues: [] }), options.contract))
    const outcomeA = aggregateOutcomes(verdictsA)
    const outcomeB = aggregateOutcomes(verdictsB)
    const subject = rb[0]?.subject ?? ra[0]?.subject
    aSubjectCases.push({ subject, outcome: outcomeA })
    bSubjectCases.push({ subject, outcome: outcomeB })
    cases.push({
      id,
      subject,
      a: outcomeA,
      b: outcomeB,
      aVerdict: verdictsA[0]!,
      bVerdict: verdictsB[0]!,
    })
    paired.push({ id, a: outcomeA, b: outcomeB, subject })
    aRuns.push(verdictsA.map(outcomeOf))
    bRuns.push(verdictsB.map(outcomeOf))
    if (outcomeA === 'fail') failEntriesA.push({ id, failingChecks: failingChecksOf(verdictsA[0]!) })
    if (outcomeB === 'fail') failEntriesB.push({ id, failingChecks: failingChecksOf(verdictsB[0]!) })

    // 连续指标取终态 usage 的 tokens（每组第一条记录）；缺失就不进入 bootstrap
    const costA = totalTokens(ra[0]!.events)
    const costB = totalTokens(rb[0]!.events)
    if (costA !== null && costB !== null) metricPairs.push({ a: costA, b: costB })
  }

  const counts = countPaired(paired)
  const evaluable = counts.bothPass + counts.bothFail + counts.aOnly + counts.bOnly
  const passRateA = evaluable === 0 ? 0 : (counts.bothPass + counts.aOnly) / evaluable
  const passRateB = evaluable === 0 ? 0 : (counts.bothPass + counts.bOnly) / evaluable
  const diff = passRateB - passRateA

  const mcnemar = mcnemarExact(counts.aOnly, counts.bOnly, alpha)
  const diffCI = pairedDifferenceInterval(counts.bOnly, counts.aOnly)
  const mdd = minimumDetectableDifference(evaluable, passRateA, alpha, power)
  const sampleSufficient = mdd !== null && Math.abs(diff) >= mdd
  if (mcnemar.reason === 'small-sample') {
    notes.push(`有效配对 ${evaluable} < 10：不做显著性检验，直接报「不可判定」（§10 C）`)
  } else if (mcnemar.reason === 'zero-variance') {
    notes.push('两组判定完全一致（McNemar 分母为 0，零方差）：不做显著性检验（§10 C）')
  } else if (!sampleSufficient) {
    notes.push(`观测差异 ${(diff * 100).toFixed(1)}pp 低于最小可检出差异 ${((mdd ?? 0) * 100).toFixed(1)}pp：样本量不足，「不可判定」（§11）`)
  }
  if (counts.inconclusive > 0) {
    notes.push(`${counts.inconclusive} 个 case 含 INCONCLUSIVE，已单列且不计入通过或失败`)
  }

  const errorUpper = options.audit
    ? maxNullable(options.audit.falsePassUpper, options.audit.falseKillUpper)
    : null
  const distortionThreshold = errorUpper ?? mdd ?? 0.1
  const order = verdictOrder(aSubjectCases, bSubjectCases, distortionThreshold)

  let auditClassification: AuditSensitivity['classification'] = 'not-provided'
  if (options.audit) {
    if (errorUpper === null) {
      auditClassification = 'not-provided'
    } else if (errorUpper <= Math.abs(diff)) {
      auditClassification = 'noise-below-diff'
    } else if (order.classification === 'reversal') {
      auditClassification = 'reversal'
    } else if (order.classification === 'margin-distorted') {
      auditClassification = 'margin-distorted'
    } else if (order.classification === 'gap-unchanged') {
      auditClassification = 'gap-unchanged'
    } else {
      auditClassification = 'annotated-single-subject'
    }
    notes.push(AUDIT_CAVEAT)
  }
  const auditSensitivity: AuditSensitivity = {
    provided: Boolean(options.audit),
    errorUpper,
    exceedsObservedDiff: errorUpper === null ? null : errorUpper > Math.abs(diff),
    caveat: AUDIT_CAVEAT,
    classification: auditClassification,
  }

  let decision: CompareReport['decision'] = 'no-significant-difference'
  if (mcnemar.reason !== 'ok' || !sampleSufficient || evaluable < 10) {
    decision = 'indeterminate'
  } else if (mcnemar.significant) {
    decision = diff > 0 ? 'significant-improvement' : 'significant-regression'
  }

  let conclusionRisk: CompareReport['conclusionRisk'] = 'clear'
  if (order.classification === 'reversal' || auditClassification === 'reversal') {
    conclusionRisk = 'invalidated'
    notes.push('排名反转：结论失效，需剔除缺陷 case 或修复判分器后重跑（§11.5 四）')
  } else if (order.classification === 'margin-distorted' || auditClassification === 'margin-distorted') {
    conclusionRisk = 'risk'
    notes.push('分差失真：名次虽未变但领先幅度显著变化，标记风险或剔除后重算（§11.5 四）')
  } else if (order.classification === 'gap-unchanged' || auditClassification === 'gap-unchanged' || auditClassification === 'annotated-single-subject') {
    conclusionRisk = 'annotated'
    notes.push('分差不变 / 可能受判分器误差影响：保留并标注，后续版本修（§11.5 四）')
  }

  const hasRepeats = aRuns.some((r) => r.length > 1) || bRuns.some((r) => r.length > 1)
  let reliability: { a: ReliabilityResult | null; b: ReliabilityResult | null } | null = null
  if (hasRepeats) {
    const ks = new Set([...aRuns, ...bRuns].map((r) => r.length))
    if (ks.size === 1 && [...ks][0]! > 1) {
      reliability = { a: reliabilityOfRuns(aRuns), b: reliabilityOfRuns(bRuns) }
    } else {
      notes.push('各 case 重复次数不一致：pass^k 不可计算（需要每个 case 都跑同样的 k 次）')
    }
  }
  return {
    n: evaluable,
    inconclusive: counts.inconclusive,
    missingIds: { inAOnly, inBOnly },
    passRateA,
    passRateB,
    diff,
    wilsonA: wilsonIntervalFromRate(counts.bothPass + counts.aOnly, evaluable),
    wilsonB: wilsonIntervalFromRate(counts.bothPass + counts.bOnly, evaluable),
    paired: counts,
    regressions: cases.filter((c) => c.a === 'pass' && c.b === 'fail').map((c) => c.id),
    improvements: cases.filter((c) => c.a === 'fail' && c.b === 'pass').map((c) => c.id),
    mcnemar,
    diffCI,
    minimumDetectableDifference: mdd,
    sampleSufficient,
    metricCI: pairedBootstrapInterval(metricPairs),
    reliability,
    failureClusters: {
      a: clusterFailures(failEntriesA),
      b: clusterFailures(failEntriesB),
    },
    order,
    auditSensitivity,
    decision,
    conclusionRisk,
    notes,
    cases,
  }
}

function maxNullable(x: number | null, y: number | null): number | null {
  if (x === null) return y
  if (y === null) return x
  return Math.max(x, y)
}

function totalTokens(events: Event[]): number | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (!e || (e.type !== 'execution.completed' && e.type !== 'execution.failed' && e.type !== 'execution.cancelled')) {
      continue
    }
    if (e.usage === undefined || e.usage.length === 0) return null
    return e.usage.reduce((sum, u) => sum + u.input + u.output, 0)
  }
  return null
}
