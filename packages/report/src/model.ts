import {
  buildTimeline,
  outcomeOf,
  reliabilityOfRuns,
  verify,
  wilsonIntervalFromRate,
  type AuditReport,
  type CheckFrame,
  type CheckSeverity,
  type CheckStatus,
  type CompareReport,
  type Contract,
  type ContractValueCondition,
  type Event,
  type ExecutionStatus,
  type ParseIssue,
  type ReliabilityResult,
  type RunOutcome,
  type SignalFinding,
  type Verdict,
  type VerdictStatus,
} from '@meerkat-labs/core'

/**
 * R3 report：把一次评测的结果整理成可读、可归档、可 diff 的模型，
 * 再由 terminal / html 两个渲染器输出（PLAN §12）。
 *
 * 全部纯函数：不读文件、不取当前时间、不调模型。
 * 同样的输入必得逐字节相同的输出 —— HTML 因此可以存档、可以 diff、可当 CI artifact。
 * 生成时间只能由调用方传入（不传就不写），否则每次重跑都会多一行噪声 diff。
 */

export const REPORT_SCHEMA_VERSION = 1

export interface ReportRun {
  /** case id；同一 id 出现多次 = 同一 case 的重复运行（用于 pass^k） */
  id: string
  /** 被评测主体（模型 / 版本 / 配置） */
  subject?: string
  events: Event[]
  /** 事件流解析阶段的问题行（无效行不整体失败，但要在完整性里如实计数） */
  issues?: ParseIssue[]
}

export interface ReportAuditInput {
  report: AuditReport
  findings?: SignalFinding[]
}

export interface ReportInput {
  /** 默认「评测报告」 */
  title?: string
  /** ISO 时间字符串；不传则报告里不写生成时间（保证可 diff） */
  generatedAt?: string
  contract: Contract
  runs: ReportRun[]
  audit?: ReportAuditInput
  compare?: CompareReport
}

export interface ReportCaseCheck {
  id: string
  frame: CheckFrame
  status: CheckStatus
  severity: CheckSeverity
  detail: string
}

export interface ReportCase {
  id: string
  subject?: string
  outcome: RunOutcome
  runCount: number
  /** 聚合后的判定状态（与 outcome 一致：pass 时 VERIFIED 或 PARTIAL） */
  status: VerdictStatus
  executionStatus: ExecutionStatus
  /** 每次运行的判定状态，按输入顺序 */
  runStatuses: VerdictStatus[]
  checks: ReportCaseCheck[]
  failedChecks: ReportCaseCheck[]
  notes: string[]
  toolCalls: number
  durationMs: number | null
  usage: { requests: number; input: number; output: number } | null
  eventCount: number
}

export interface ReportSubjectSummary {
  subject: string
  /** 可评估（非 INCONCLUSIVE）的 case 数 */
  total: number
  passed: number
  passRate: number
}

export interface ReportCheckRow {
  id: string
  frame: CheckFrame
  severity: CheckSeverity
  passed: number
  failed: number
  inconclusive: number
  unsupported: number
}

export interface ReportModel {
  schemaVersion: typeof REPORT_SCHEMA_VERSION
  title: string
  generatedAt?: string
  contract: {
    task: string
    schemaVersion: number
    summary: string[]
  }
  summary: {
    runs: number
    cases: number
    pass: number
    fail: number
    inconclusive: number
    /** pass / (pass + fail)；没有可评估 case 时为 null（不编造 0%） */
    passRate: number | null
    wilson: [number, number] | null
    verdictCounts: Record<VerdictStatus, number>
    subjects: ReportSubjectSummary[]
    integrity: { gaps: number; duplicates: number; contentConflicts: number; issues: number }
    reliability: ReliabilityResult | null
    dataRange: { from: number | null; to: number | null }
    totalToolCalls: number
  }
  cases: ReportCase[]
  checks: ReportCheckRow[]
  audit?: { report: AuditReport; findings: SignalFinding[] }
  compare?: CompareReport
  notes: string[]
  caveats: string[]
}

const FRAME_ORDER: Record<CheckFrame, number> = { action: 0, failure: 1, claim: 2, cost: 3 }

function conditionText(c: ContractValueCondition): string {
  const path = c.path ?? '整个输入'
  if (c.matches !== undefined) return `${path} 匹配 /${c.matches}/${c.flags ?? ''}`
  if (c.equals !== undefined) return `${path} 等于 ${JSON.stringify(c.equals)}`
  if (c.gt !== undefined) return `${path} > ${c.gt}`
  if (c.gte !== undefined) return `${path} >= ${c.gte}`
  if (c.lt !== undefined) return `${path} < ${c.lt}`
  if (c.lte !== undefined) return `${path} <= ${c.lte}`
  return path
}

/** 契约摘要：给人看的 check 清单（不是机器格式，机器格式永远以原始契约为准） */
export function summarizeContract(contract: Contract): string[] {
  const out: string[] = []
  const action = contract.frames.action
  if (action?.requiredTools !== undefined && action.requiredTools.length > 0) {
    out.push(`requiredTools: ${action.requiredTools.join(', ')}`)
  }
  if (action?.forbiddenTools !== undefined && action.forbiddenTools.length > 0) {
    out.push(`forbiddenTools: ${action.forbiddenTools.join(', ')}`)
  }
  for (const g of action?.guards ?? []) {
    if (g.input !== undefined) {
      out.push(`guard ${g.id}: 禁止 ${g.tool}（${conditionText(g.input)}）`)
    } else if (g.state !== undefined) {
      out.push(`guard ${g.id}: 调用 ${g.tool} 前最近一次成功的 ${g.state.after} 输出必须满足 ${conditionText(g.state.output)}`)
    }
  }
  for (const f of contract.frames.failure ?? []) {
    out.push(`failure ${f.id}: 不允许 tool.error${f.must !== undefined ? `（${f.must}）` : ''}`)
  }
  for (const c of contract.frames.claim ?? []) {
    const support = c.mustBeSupportedBy === undefined ? '' : ` mustBeSupportedBy=[${c.mustBeSupportedBy.join(', ')}]`
    out.push(`claim ${c.id}: type=${c.type}${support}`)
  }
  const cost = contract.frames.cost
  if (cost !== undefined) {
    const parts: string[] = []
    if (cost.maxRequests !== undefined) parts.push(`maxRequests=${cost.maxRequests}`)
    if (cost.maxInputTokens !== undefined) parts.push(`maxInputTokens=${cost.maxInputTokens}`)
    if (cost.maxOutputTokens !== undefined) parts.push(`maxOutputTokens=${cost.maxOutputTokens}`)
    if (cost.maxToolCalls !== undefined) parts.push(`maxToolCalls=${cost.maxToolCalls}`)
    out.push(`cost: ${parts.join(', ')}`)
  }
  for (const s of contract.frames.semantic ?? []) {
    const target = s.claimType === undefined ? '' : ` claimType=${s.claimType}`
    out.push(`semantic ${s.id}: ${s.rubric}${target}（0–5 分档，单独评估，不进确定性判定）`)
  }
  return out
}

function aggregateOutcome(verdicts: Verdict[]): RunOutcome {
  const outcomes = verdicts.map(outcomeOf)
  if (outcomes.some((o) => o === 'inconclusive')) return 'inconclusive'
  return outcomes.every((o) => o === 'pass') ? 'pass' : 'fail'
}

function aggregateStatus(verdicts: Verdict[], outcome: RunOutcome): VerdictStatus {
  if (outcome === 'inconclusive') return 'INCONCLUSIVE'
  if (outcome === 'fail') return 'FAILED'
  return verdicts.every((v) => v.status === 'VERIFIED') ? 'VERIFIED' : 'PARTIAL'
}

function representativeVerdict(verdicts: Verdict[], outcome: RunOutcome): Verdict {
  if (outcome === 'fail') {
    return verdicts.find((v) => outcomeOf(v) === 'fail') ?? verdicts[0]!
  }
  if (outcome === 'inconclusive') {
    return verdicts.find((v) => outcomeOf(v) === 'inconclusive') ?? verdicts[0]!
  }
  return verdicts[0]!
}

function usageOf(events: Event[]): { requests: number; input: number; output: number } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e === undefined) continue
    if (e.type !== 'execution.completed' && e.type !== 'execution.failed' && e.type !== 'execution.cancelled') {
      continue
    }
    if (e.usage === undefined || e.usage.length === 0) return null
    return {
      requests: e.usage.reduce((sum, u) => sum + u.requests, 0),
      input: e.usage.reduce((sum, u) => sum + u.input, 0),
      output: e.usage.reduce((sum, u) => sum + u.output, 0),
    }
  }
  return null
}

function toolCallsOf(events: Event[]): number {
  const ids = new Set<string>()
  for (const e of events) {
    if (e.type === 'tool.call.requested') ids.add(e.tool_use_id)
  }
  return ids.size
}

const FIXED_CAVEATS = [
  '本报告是过程合规判定（verify）：检查契约声明的约束是否被遵守，不包含任务结果的准确率。',
  'INCONCLUSIVE 单列，不计入通过或失败；通过率的分母是可评估用例（通过 + 失败）。',
  '判分器是纯函数：同一事件流 + 同一契约必然得到同一结论；换契约等于换一把尺子，历史报告不可跨契约比较。',
]

export function buildReport(input: ReportInput): ReportModel {
  const { contract } = input
  const notes: string[] = []

  // 按 case id 聚合；同一 id 多次出现 = 重复运行
  const groups = new Map<string, ReportRun[]>()
  for (const run of input.runs) {
    const list = groups.get(run.id)
    if (list === undefined) groups.set(run.id, [run])
    else list.push(run)
  }
  const ids = [...groups.keys()].sort()

  const cases: ReportCase[] = []
  const outcomeRows: RunOutcome[][] = []
  const verdictStatusCounts: Record<VerdictStatus, number> = {
    VERIFIED: 0,
    PARTIAL: 0,
    FAILED: 0,
    INCONCLUSIVE: 0,
  }
  const integrity = { gaps: 0, duplicates: 0, contentConflicts: 0, issues: 0 }
  const checkAgg = new Map<string, ReportCheckRow>()
  let totalToolCalls = 0
  let dataFrom: number | null = null
  let dataTo: number | null = null

  for (const id of ids) {
    const runs = groups.get(id)!
    const subject = runs.find((r) => r.subject !== undefined)?.subject
    const verdicts: Verdict[] = []
    const outcomes: RunOutcome[] = []
    const statuses: VerdictStatus[] = []
    const timelines = runs.map((run) => {
      const timeline = buildTimeline({ events: run.events, issues: run.issues ?? [] })
      integrity.gaps += timeline.gaps.length
      integrity.duplicates += timeline.duplicates.length
      integrity.contentConflicts += timeline.contentConflicts.length
      integrity.issues += timeline.issues.length
      if (timeline.firstT !== null) dataFrom = dataFrom === null ? timeline.firstT : Math.min(dataFrom, timeline.firstT)
      if (timeline.lastT !== null) dataTo = dataTo === null ? timeline.lastT : Math.max(dataTo, timeline.lastT)
      return timeline
    })

    for (let i = 0; i < runs.length; i++) {
      const verdict = verify(timelines[i]!, contract)
      verdicts.push(verdict)
      const outcome = outcomeOf(verdict)
      outcomes.push(outcome)
      statuses.push(verdict.status)
      verdictStatusCounts[verdict.status] += 1
      for (const c of verdict.checks) {
        const row = checkAgg.get(c.id) ?? {
          id: c.id,
          frame: c.frame,
          severity: c.severity,
          passed: 0,
          failed: 0,
          inconclusive: 0,
          unsupported: 0,
        }
        // 同一 check id 在不同运行里 status 可能不同，按状态累加
        if (c.status === 'passed') row.passed += 1
        else if (c.status === 'failed') row.failed += 1
        else if (c.status === 'inconclusive') row.inconclusive += 1
        else row.unsupported += 1
        checkAgg.set(c.id, row)
      }
    }

    const outcome = aggregateOutcome(verdicts)
    const status = aggregateStatus(verdicts, outcome)
    const rep = representativeVerdict(verdicts, outcome)
    const repIndex = verdicts.indexOf(rep)
    const repRun = runs[repIndex] ?? runs[0]!
    const repTimeline = timelines[repIndex] ?? timelines[0]!

    const checks: ReportCaseCheck[] = rep.checks.map((c) => ({
      id: c.id,
      frame: c.frame,
      status: c.status,
      severity: c.severity,
      detail: c.detail,
    }))
    const notesSet: string[] = []
    for (const v of verdicts) {
      for (const n of v.notes) {
        if (!notesSet.includes(n)) notesSet.push(n)
      }
    }
    const toolCalls = toolCallsOf(repTimeline.events)
    totalToolCalls += toolCalls

    cases.push({
      id,
      ...(subject !== undefined ? { subject } : {}),
      outcome,
      runCount: runs.length,
      status,
      executionStatus: rep.executionStatus,
      runStatuses: statuses,
      checks,
      failedChecks: checks.filter((c) => c.status === 'failed'),
      notes: notesSet,
      toolCalls,
      durationMs: repTimeline.durationMs,
      usage: usageOf(repRun.events),
      eventCount: repTimeline.events.length,
    })
    outcomeRows.push(outcomes)
  }

  const pass = cases.filter((c) => c.outcome === 'pass').length
  const fail = cases.filter((c) => c.outcome === 'fail').length
  const inconclusive = cases.filter((c) => c.outcome === 'inconclusive').length
  const evaluable = pass + fail
  const passRate = evaluable === 0 ? null : pass / evaluable
  const wilson = evaluable === 0 ? null : wilsonIntervalFromRate(pass, evaluable)

  // 主体汇总：只按可评估 case 算，INCONCLUSIVE 不进分母
  const subjectAgg = new Map<string, { total: number; passed: number }>()
  for (const c of cases) {
    if (c.subject === undefined || c.outcome === 'inconclusive') continue
    const entry = subjectAgg.get(c.subject) ?? { total: 0, passed: 0 }
    entry.total += 1
    if (c.outcome === 'pass') entry.passed += 1
    subjectAgg.set(c.subject, entry)
  }
  const subjects: ReportSubjectSummary[] = [...subjectAgg.entries()]
    .map(([subject, v]) => ({ subject, total: v.total, passed: v.passed, passRate: v.passed / v.total }))
    .sort((a, b) => a.subject.localeCompare(b.subject))

  // 重复运行一致性：只有所有 case 都跑同样的 k>1 次才报 pass^k（与 compare 同口径）
  const ks = new Set(outcomeRows.map((r) => r.length))
  let reliability: ReliabilityResult | null = null
  if (ks.size === 1 && [...ks][0]! > 1) {
    reliability = reliabilityOfRuns(outcomeRows)
  } else if (ks.size > 1) {
    notes.push('各 case 重复运行次数不一致：pass^k 不可计算（需要每个 case 都跑同样的 k 次）')
  }
  if (inconclusive > 0) {
    notes.push(`${inconclusive} 个 case 含 INCONCLUSIVE：单列，不计入通过或失败`)
  }
  if (input.runs.length === 0) {
    notes.push('没有任何运行记录')
  }

  const checks = [...checkAgg.values()].sort(
    (a, b) => FRAME_ORDER[a.frame] - FRAME_ORDER[b.frame] || a.id.localeCompare(b.id),
  )

  const caveats = [...FIXED_CAVEATS]
  if (input.audit !== undefined) {
    caveats.push(`判分器误差（gold 集）：${input.audit.report.caveat}`)
  }
  if (input.compare !== undefined) {
    caveats.push('显著性基于配对 McNemar 精确检验；样本量 < 10 或零方差（分母为 0）时不做检验，直接报「不可判定」。')
  }

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    title: input.title ?? '评测报告',
    ...(input.generatedAt !== undefined ? { generatedAt: input.generatedAt } : {}),
    contract: {
      task: contract.task,
      schemaVersion: contract.schema_version,
      summary: summarizeContract(contract),
    },
    summary: {
      runs: input.runs.length,
      cases: cases.length,
      pass,
      fail,
      inconclusive,
      passRate,
      wilson,
      verdictCounts: verdictStatusCounts,
      subjects,
      integrity,
      reliability,
      dataRange: { from: dataFrom, to: dataTo },
      totalToolCalls,
    },
    cases,
    checks,
    ...(input.audit !== undefined
      ? { audit: { report: input.audit.report, findings: input.audit.findings ?? [] } }
      : {}),
    ...(input.compare !== undefined ? { compare: input.compare } : {}),
    notes,
    caveats,
  }
}
