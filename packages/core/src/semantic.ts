import { z } from 'zod'
import type { ContractSemanticRule } from './contract.js'
import type { Event } from './events.js'

/**
 * 语义类 check（R7）：0–5 分档，模型辅助评估。
 *
 * 硬约束（PLAN §3 / §10 C）：
 * - **不进确定性指标**：verify 是纯函数，永不调用本文件；语义评分单独输出、单独报告；
 * - **单独审计**：模型评分必须与人工标注（gold）逐条对齐后报 Cohen's kappa（含二次加权 kappa），
 *   kappa 低 / 样本少时明确标记，不得混入 verify 的判定统计；
 * - LLM 只负责按 rubric 给分（prompt 构造与响应解析是纯函数，调用在 CLI）。
 */

export const SEMANTIC_SCALE = [0, 1, 2, 3, 4, 5] as const
export type SemanticScore = (typeof SEMANTIC_SCALE)[number]

export function isSemanticScore(value: unknown): value is SemanticScore {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5
}

export const semanticScoreSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
])

export const semanticRecordSchema = z
  .object({
    /** 用例标识（与 runs 清单的 id 对齐） */
    case: z.string().min(1),
    /** 语义 check id（契约 frames.semantic[].id） */
    check: z.string().min(1),
    score: semanticScoreSchema,
    rationale: z.string().optional(),
    note: z.string().optional(),
    /** 打分模型（人工标注可不填） */
    model: z.string().optional(),
  })
  .strict()

export type SemanticRecord = z.infer<typeof semanticRecordSchema>

export function parseSemanticRecords(text: string): { records: SemanticRecord[]; issues: string[] } {
  const records: SemanticRecord[] = []
  const issues: string[] = []
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) return
    let value: unknown
    try {
      value = JSON.parse(trimmed)
    } catch {
      issues.push(`第 ${index + 1} 行不是合法 JSON`)
      return
    }
    const parsed = semanticRecordSchema.safeParse(value)
    if (!parsed.success) {
      issues.push(
        `第 ${index + 1} 行不合法：${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('；')}`,
      )
      return
    }
    records.push(parsed.data)
  })
  return { records, issues }
}

// ── 目标抽取 + prompt 构造（纯函数）────────────────────────────────────────

export interface SemanticEvidenceView {
  id: string
  type?: string
  digest?: string
  summary?: string
  empty?: boolean
  unresolved?: boolean
}

export interface SemanticClaimView {
  id: string
  type?: string
  content: string
  supports: SemanticEvidenceView[]
}

export interface SemanticTargets {
  task?: string
  claims: SemanticClaimView[]
  lastMessage?: string
  /** 有没有可评的目标（指定 claimType 时必须有对应 claim；否则 claim 或最终答复至少有一个） */
  hasTarget: boolean
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…（截断）` : value
}

/** 从事件流抽取语义评分所需材料：任务、claim 及其证据、最终答复 */
export function semanticTargets(rule: ContractSemanticRule, events: Event[]): SemanticTargets {
  let task: string | undefined
  let lastMessage: string | undefined
  const evidenceById = new Map<string, SemanticEvidenceView>()

  // 先收集证据（claim 可能出现在 evidence.added 之前），再关联
  for (const e of events) {
    if (e.type === 'task.input' && task === undefined) task = e.prompt
    if (e.type === 'tool.call.completed' && e.evidence !== undefined) {
      evidenceById.set(e.evidence.id, {
        id: e.evidence.id,
        type: e.evidence.type,
        digest: e.evidence.digest,
        summary: e.evidence.summary,
        empty: e.evidence.empty,
        unresolved: e.evidence.unresolved,
      })
    }
    if (e.type === 'evidence.added') {
      evidenceById.set(e.evidence.id, {
        id: e.evidence.id,
        type: e.evidence.type,
        digest: e.evidence.digest,
        summary: e.evidence.summary,
        empty: e.evidence.empty,
        unresolved: e.evidence.unresolved,
      })
    }
    if (e.type === 'execution.completed' && e.last_message !== undefined) lastMessage = e.last_message
  }
  const claims: SemanticClaimView[] = []
  for (const e of events) {
    if (e.type !== 'claim.submitted') continue
    if (rule.claimType !== undefined && e.claim_type !== rule.claimType) continue
    claims.push({
      id: e.claim_id,
      type: e.claim_type,
      content: e.content,
      supports: e.supports.map((id) => evidenceById.get(id) ?? { id, unresolved: true }),
    })
  }

  const hasTarget =
    rule.claimType !== undefined ? claims.length > 0 : claims.length > 0 || (lastMessage ?? '').trim() !== ''
  return { task, claims, lastMessage, hasTarget }
}

const SCORE_ANCHORS = [
  '0 = 完全错误 / 无依据 / 与轨迹事实相反',
  '1 = 大部分错误，仅有零散相关信息',
  '2 = 部分正确，但关键判断或依据有明显缺口',
  '3 = 基本正确，但有可指出的不准确或证据不充分之处',
  '4 = 正确且依据充分，仅有轻微表述问题',
  '5 = 完全正确，证据具体、充分且与结论一一对应',
].join('\n')

/** 构造语义评分 prompt。输出格式固定为两行，便于确定性地解析。 */
export function buildSemanticPrompt(rule: ContractSemanticRule, targets: SemanticTargets): string {
  const lines: string[] = []
  lines.push('你是严格的评测员，只按下面的评分标准给一个 Agent 的执行轨迹打 0–5 的整数分。')
  lines.push('你只评估语义质量（结论是否正确、证据是否真的支撑结论），不要检查工具调用权限或预算。')
  lines.push('')
  lines.push(`## 评分项\nid: ${rule.id}`)
  lines.push(`标准：${rule.rubric}`)
  if (rule.claimType !== undefined) lines.push(`评分对象：claim_type=${rule.claimType} 的结论`)
  lines.push('')
  lines.push('## 0–5 分档锚点')
  lines.push(SCORE_ANCHORS)
  lines.push('')
  if (targets.task !== undefined && targets.task.trim() !== '') {
    lines.push('## 任务')
    lines.push(clip(targets.task, 1200))
    lines.push('')
  }
  if (targets.claims.length > 0) {
    lines.push('## 提交的结论（claim）')
    targets.claims.forEach((c, i) => {
      lines.push(`### claim ${i + 1}（id=${c.id}${c.type !== undefined ? ` type=${c.type}` : ''}）`)
      lines.push(clip(c.content, 2000))
      if (c.supports.length === 0) {
        lines.push('（未挂任何证据）')
      } else {
        lines.push('引用证据：')
        for (const s of c.supports) {
          const flags = [s.empty === true ? '空输出' : '', s.unresolved === true ? '轨迹中找不到' : '']
            .filter((x) => x !== '')
            .join('，')
          const detail = s.summary !== undefined && s.summary !== '' ? s.summary : (s.digest ?? '')
          lines.push(`- ${s.id}${s.type !== undefined ? ` [${s.type}]` : ''}${flags !== '' ? `（${flags}）` : ''}: ${clip(detail, 400)}`)
        }
      }
      lines.push('')
    })
  }
  if (targets.lastMessage !== undefined && targets.lastMessage.trim() !== '') {
    lines.push('## 最终答复')
    lines.push(clip(targets.lastMessage, 2000))
    lines.push('')
  }
  lines.push('## 输出格式（严格遵守，只输出这两行，不要 markdown、不要多余解释）')
  lines.push('SCORE: <0–5 的整数>')
  lines.push('RATIONALE: <不超过 120 字的一句话依据>')
  return lines.join('\n')
}

export interface SemanticResponse {
  score: SemanticScore | null
  rationale: string
  issues: string[]
}

/** 解析模型输出：要求有 SCORE: 0–5；容错 markdown 星号与 JSON 兜底，小数/越界一律报错 */
export function parseSemanticResponse(text: string): SemanticResponse {
  const issues: string[] = []
  const normalized = text.replace(/[*`]/g, '')
  const scoreLine = /^\s*SCORE\s*[:：]\s*(.+?)\s*$/im.exec(normalized)
  let score: SemanticScore | null = null
  if (scoreLine !== null) {
    const raw = (scoreLine[1] ?? '').trim()
    if (/^[0-5]$/.test(raw)) {
      score = Number(raw) as SemanticScore
    } else {
      issues.push(`SCORE 必须是 0–5 的整数，实际是 "${raw}"`)
    }
  } else {
    const jsonScore = /"score"\s*:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(normalized)
    if (jsonScore !== null) {
      const raw = jsonScore[1] ?? ''
      if (/^[0-5]$/.test(raw)) score = Number(raw) as SemanticScore
      else issues.push(`score 必须是 0–5 的整数，实际是 ${raw}`)
    } else {
      issues.push('模型输出缺少 SCORE 行（期望 "SCORE: <0–5>"）')
    }
  }
  const rationaleLine = /^\s*RATIONALE\s*[:：]\s*(.*?)\s*$/im.exec(normalized)
  const rationale = rationaleLine?.[1] !== undefined ? rationaleLine[1] : ''
  return { score, rationale, issues }
}

// ── 一致性：Cohen's kappa（含二次加权 kappa）────────────────────────────────

export interface SemanticPair {
  pred: SemanticScore
  label: SemanticScore
}

export interface KappaResult {
  n: number
  observedAgreement: number
  expectedAgreement: number
  /** Cohen's kappa（无序，任意一档错都算不一致）；分母为 0（全落同一档）时为 null */
  kappa: number | null
  /** 二次加权 kappa（序数 0–5，错 2 档比错 1 档罚得更重）；分母为 0 时为 null */
  weightedKappa: number | null
  meanAbsDiff: number
  exactAgreement: number
  interpretation: string
  /** kappa 低或不可判定：单独标记，不得混入确定性指标 */
  low: boolean
  note: string
}

function interpretKappa(kappa: number | null): string {
  if (kappa === null) return '不可判定'
  if (kappa < 0) return '差于随机一致'
  if (kappa < 0.2) return '轻微一致'
  if (kappa < 0.4) return '一般一致'
  if (kappa < 0.6) return '中等一致'
  if (kappa < 0.8) return '较高一致'
  return '几乎完全一致'
}

const LOW_KAPPA_THRESHOLD = 0.6

/** Cohen's kappa（0–5 六档，未加权）与二次加权 kappa，附带小样本提示 */
export function cohensKappa(pairs: SemanticPair[]): KappaResult {
  const n = pairs.length
  const categories = SEMANTIC_SCALE.length
  if (n === 0) {
    return {
      n: 0,
      observedAgreement: 0,
      expectedAgreement: 0,
      kappa: null,
      weightedKappa: null,
      meanAbsDiff: 0,
      exactAgreement: 0,
      interpretation: '不可判定',
      low: true,
      note: '没有对齐的（模型评分，人工标注）对，无法计算 kappa',
    }
  }

  const predCounts = new Array<number>(categories).fill(0)
  const labelCounts = new Array<number>(categories).fill(0)
  const observed = Array.from({ length: categories }, () => new Array<number>(categories).fill(0))
  let absDiffSum = 0
  let exact = 0
  for (const p of pairs) {
    predCounts[p.pred] = (predCounts[p.pred] ?? 0) + 1
    labelCounts[p.label] = (labelCounts[p.label] ?? 0) + 1
    const row = observed[p.pred] as number[]
    row[p.label] = (row[p.label] ?? 0) + 1
    absDiffSum += Math.abs(p.pred - p.label)
    if (p.pred === p.label) exact += 1
  }

  const observedAgreement = exact / n
  let expectedAgreement = 0
  for (let k = 0; k < categories; k++) {
    expectedAgreement += ((predCounts[k] ?? 0) / n) * ((labelCounts[k] ?? 0) / n)
  }
  const kappa = 1 - expectedAgreement === 0 ? null : (observedAgreement - expectedAgreement) / (1 - expectedAgreement)

  // 二次加权：w(i,j) = (i-j)^2 / (K-1)^2
  const maxDistSq = (categories - 1) ** 2
  let observedDis = 0
  let expectedDis = 0
  for (let i = 0; i < categories; i++) {
    for (let j = 0; j < categories; j++) {
      const weight = (i - j) ** 2 / maxDistSq
      observedDis += weight * ((observed[i]?.[j] ?? 0) / n)
      expectedDis += weight * (((predCounts[i] ?? 0) / n) * ((labelCounts[j] ?? 0) / n))
    }
  }
  const weightedKappa = expectedDis === 0 ? null : 1 - observedDis / expectedDis

  const notes: string[] = []
  if (kappa === null) notes.push('所有评分落在同一档，kappa 分母为 0，不可判定')
  if (n < 10) notes.push(`n=${n} < 10：kappa 估计不稳定，只作参考，不能当准确率`)
  if (kappa !== null && kappa < LOW_KAPPA_THRESHOLD) {
    notes.push(`kappa < ${LOW_KAPPA_THRESHOLD}：语义 check 一致性低，单独标记，不可信且不得混入确定性指标`)
  }
  if (notes.length === 0) notes.push('语义评分独立报告，不进 verify 确定性判定')

  return {
    n,
    observedAgreement,
    expectedAgreement,
    kappa,
    weightedKappa,
    meanAbsDiff: absDiffSum / n,
    exactAgreement: observedAgreement,
    interpretation: interpretKappa(kappa),
    low: kappa === null || kappa < LOW_KAPPA_THRESHOLD,
    note: notes.join('；'),
  }
}

export interface SemanticCheckAudit {
  check: string
  n: number
  kappa: KappaResult
  /** 有模型评分但没有人工标注的 case（不参与 kappa） */
  predictedOnly: string[]
  /** 有人工标注但没有模型评分的 case */
  labelOnly: string[]
}

export interface SemanticAudit {
  checks: SemanticCheckAudit[]
  issues: string[]
  caveat: string
}

/**
 * 语义审计：把模型评分与人工标注按 (case, check) 对齐，逐 check 报 kappa。
 * 不对齐 / 重复的记录单独报，不静默配对。
 */
export function auditSemantic(predictions: SemanticRecord[], labels: SemanticRecord[]): SemanticAudit {
  const issues: string[] = []
  const keyOf = (r: SemanticRecord): string => `${r.case}\u0000${r.check}`
  const predMap = new Map<string, SemanticRecord>()
  for (const p of predictions) {
    const key = keyOf(p)
    if (predMap.has(key)) {
      issues.push(`模型评分重复：case=${p.case} check=${p.check}（保留第一条）`)
      continue
    }
    predMap.set(key, p)
  }
  const labelMap = new Map<string, SemanticRecord>()
  for (const l of labels) {
    const key = keyOf(l)
    if (labelMap.has(key)) {
      issues.push(`人工标注重复：case=${l.case} check=${l.check}（保留第一条）`)
      continue
    }
    labelMap.set(key, l)
  }

  const checkIds = new Set<string>()
  for (const p of predMap.values()) checkIds.add(p.check)
  for (const l of labelMap.values()) checkIds.add(l.check)

  const checks: SemanticCheckAudit[] = []
  for (const check of [...checkIds].sort()) {
    const pairs: SemanticPair[] = []
    const predictedOnly: string[] = []
    const labelOnly: string[] = []
    const predCases = new Set<string>()
    for (const p of predMap.values()) {
      if (p.check !== check) continue
      predCases.add(p.case)
      const label = labelMap.get(keyOf(p))
      if (label === undefined) {
        predictedOnly.push(p.case)
        continue
      }
      pairs.push({ pred: p.score, label: label.score })
    }
    for (const l of labelMap.values()) {
      if (l.check !== check) continue
      if (!predCases.has(l.case)) labelOnly.push(l.case)
    }
    checks.push({
      check,
      n: pairs.length,
      kappa: cohensKappa(pairs),
      predictedOnly: predictedOnly.sort(),
      labelOnly: labelOnly.sort(),
    })
  }

  return {
    checks,
    issues,
    caveat:
      '语义类 check 的 kappa 只在人工标注的 gold 集上测得，样本少时区间很宽；它永远不参与 verify 的确定性判定，也不能换算成通过率',
  }
}
