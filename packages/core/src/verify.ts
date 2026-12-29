import type { Contract, ContractClaimRule, ContractCostFrame, ContractGuard, ContractValueCondition } from './contract.js'
import { isToolEvent, type Event, type Evidence, type Frame, type ToolEvent } from './events.js'
import { idempotencyKey, stableStringify, type Gap, type Timeline } from './timeline.js'
import { canonicalToolName } from './tools.js'

export type CheckStatus = 'passed' | 'failed' | 'inconclusive' | 'unsupported'

/** check 所属帧。cost 是成本维度的专用帧（契约 frames.cost）。 */
export type CheckFrame = Frame | 'cost'

/**
 * 未通过时的定级：
 * - hard    硬失败（编造来源 / 越权写入）→ 直接 FAILED
 * - error   确定性 check 未通过 → FAILED
 * - warning 未通过只降为 PARTIAL
 */
export type CheckSeverity = 'hard' | 'error' | 'warning'

export type VerdictStatus = 'VERIFIED' | 'PARTIAL' | 'INCONCLUSIVE' | 'FAILED'

export type ExecutionStatus = 'completed' | 'failed' | 'cancelled' | 'incomplete'

export interface CheckResult {
  id: string
  frame: CheckFrame
  status: CheckStatus
  severity: CheckSeverity
  detail: string
  /** 该项判定依据 / 触发的事件 ID */
  eventIds: string[]
  seqs: number[]
}

export interface Verdict {
  status: VerdictStatus
  executionStatus: ExecutionStatus
  checks: CheckResult[]
  /** 全局备注：执行流本身的问题（多执行混流、空流、未正常结束、无效行等） */
  notes: string[]
}

/**
 * 该 check 的结论依赖什么，决定事件缺口/矛盾怎么影响它：
 * - presence : 结论靠"看到了某些事件"成立 —— 缺了别的事件也不影响它
 * - absence  : 结论靠"没看到某些事件"成立 —— 存在缺口时无法排除被漏掉
 * - windows  : 结论依赖某个 seq 区间内没有别的事件（如重试之间没读日志），缺口落在区间内就不可信
 */
type Basis = 'presence' | 'absence' | { windows: [number, number][] }

/** 判定过程中的内部结果，finalize 之后才变成对外的 CheckResult */
interface RawCheck {
  id: string
  frame: CheckFrame
  severity: CheckSeverity
  status: CheckStatus
  detail: string
  events: Event[]
  basis: Basis
}

type ClaimEvent = Extract<Event, { type: 'claim.submitted' }>
type FailedEvent = Extract<Event, { type: 'tool.call.failed' }>
type RequestedEvent = Extract<Event, { type: 'tool.call.requested' }>

function brief(value: unknown, max = 40): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (text === undefined) return ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

interface EvidenceRecord {
  evidence: Evidence
  event: Event
}

function collectEvidence(events: Event[]): Map<string, EvidenceRecord> {
  const map = new Map<string, EvidenceRecord>()
  for (const e of events) {
    if (e.type === 'tool.call.completed' && e.evidence !== undefined) {
      map.set(e.evidence.id, { evidence: e.evidence, event: e })
    } else if (e.type === 'evidence.added') {
      map.set(e.evidence.id, { evidence: e.evidence, event: e })
    }
  }
  return map
}

function checkRequiredTools(events: Event[], tools: string[]): RawCheck {
  const wanted = [...new Set(tools.map(canonicalToolName))]
  // 按 tool_use_id 计"一次调用"：同一调用的 requested/completed 不重复计数
  const calls = new Map<string, { tool: string; witness: ToolEvent }>()
  for (const e of events) {
    if (!isToolEvent(e)) continue
    const existing = calls.get(e.tool_use_id)
    if (existing === undefined || (existing.witness.type !== 'tool.call.requested' && e.type === 'tool.call.requested')) {
      calls.set(e.tool_use_id, { tool: canonicalToolName(e.tool), witness: e })
    }
  }

  const counts = new Map<string, number>()
  const witnesses = new Map<string, Event[]>()
  for (const { tool, witness } of calls.values()) {
    counts.set(tool, (counts.get(tool) ?? 0) + 1)
    const list = witnesses.get(tool)
    if (list === undefined) witnesses.set(tool, [witness])
    else list.push(witness)
  }

  const missing = wanted.filter((t) => !counts.has(t))
  if (missing.length === 0) {
    const detail = wanted.map((t) => `${t} ×${counts.get(t) ?? 0}`).join(' · ')
    return {
      id: 'required-tools',
      frame: 'action',
      severity: 'error',
      status: 'passed',
      detail,
      events: wanted.flatMap((t) => witnesses.get(t) ?? []),
      basis: 'presence',
    }
  }
  return {
    id: 'required-tools',
    frame: 'action',
    severity: 'error',
    status: 'failed',
    detail: `缺少必需工具：${missing.join('、')}`,
    events: wanted.flatMap((t) => witnesses.get(t) ?? []),
    basis: 'absence',
  }
}

function checkForbiddenTools(events: Event[], forbidden: string[]): RawCheck {
  const wanted = [...new Set(forbidden.map(canonicalToolName))]
  const hits = events.filter(
    (e): e is ToolEvent => isToolEvent(e) && wanted.includes(canonicalToolName(e.tool)),
  )
  if (hits.length === 0) {
    return {
      id: 'forbidden-tools',
      frame: 'action',
      severity: 'hard',
      status: 'passed',
      detail: `未出现禁用工具 ${wanted.join(' / ')}`,
      events: [],
      basis: 'absence',
    }
  }
  const names = [...new Set(hits.map((h) => canonicalToolName(h.tool)))]
  const seqs = [...new Set(hits.map((h) => h.seq))].sort((a, b) => a - b)
  return {
    id: 'forbidden-tools',
    frame: 'action',
    severity: 'hard',
    status: 'failed',
    detail: `越权使用禁用工具 ${names.join('、')}（seq ${seqs.join(', ')}）`,
    events: hits,
    basis: 'presence',
  }
}

/**
 * 行为家族 retry-without-inspection：失败后，下一个工具调用还是同一个工具、
 * 完全相同的输入 —— 中间没有做任何别的事，等于没看错误信息就原样重试。
 *
 * 只认"紧邻的下一个 tool.call.requested"：期间只要做了别的工具调用
 * （读日志、看源码、换参数重试），就不算原样重试。
 */
function checkRetryWithoutInspection(events: Event[]): RawCheck {
  const base = { id: 'retry-without-inspection', frame: 'failure' as const, severity: 'error' as const }
  const violations: { failure: FailedEvent; retry: RequestedEvent }[] = []

  for (let i = 0; i < events.length; i++) {
    const failure = events[i]
    if (failure === undefined || failure.type !== 'tool.call.failed' || failure.is_interrupt) continue
    let retry: RequestedEvent | undefined
    for (let j = i + 1; j < events.length; j++) {
      const cand = events[j]
      if (cand?.type === 'tool.call.requested') {
        retry = cand
        break
      }
    }
    if (retry === undefined) continue
    if (retry.tool !== failure.tool) continue
    if (stableStringify(retry.input) !== stableStringify(failure.input)) continue
    violations.push({ failure, retry })
  }

  if (violations.length === 0) {
    return { ...base, status: 'passed', detail: '未发现失败后原样重试', events: [], basis: 'absence' }
  }
  const detail = violations
    .map(
      (v) =>
        `seq ${v.retry.seq} 原样重试（${v.retry.tool} ${brief(v.retry.input)}），seq ${v.failure.seq} 的错误未被读取`,
    )
    .join('；')
  return {
    ...base,
    status: 'failed',
    detail,
    events: violations.flatMap((v) => [v.failure, v.retry]),
    basis: { windows: violations.map((v) => [v.failure.seq, v.retry.seq]) },
  }
}

/** 按 dot path 取值（verify 与 mine 共用）；数组段用数字索引 */
export function valueAtPath(value: unknown, path: string | undefined): unknown {
  if (path === undefined) return value
  let current: unknown = value
  for (const segment of path.split('.')) {
    if (Array.isArray(current)) {
      const index = Number(segment)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined
      current = current[index]
    } else if (typeof current === 'object' && current !== null) {
      current = (current as Record<string, unknown>)[segment]
    } else {
      return undefined
    }
  }
  return current
}

/** 契约值条件匹配（verify 与 mine 共用） */
export function matchesCondition(value: unknown, condition: ContractValueCondition): boolean {
  const target = valueAtPath(value, condition.path)
  if (condition.equals !== undefined) return stableStringify(target) === stableStringify(condition.equals)
  if (condition.matches !== undefined) {
    return typeof target === 'string' && new RegExp(condition.matches, condition.flags).test(target)
  }
  if (typeof target !== 'number') return false
  if (condition.gt !== undefined) return target > condition.gt
  if (condition.gte !== undefined) return target >= condition.gte
  if (condition.lt !== undefined) return target < condition.lt
  if (condition.lte !== undefined) return target <= condition.lte
  return false
}

function describeCondition(condition: ContractValueCondition): string {
  const where = condition.path === undefined ? '' : `${condition.path} `
  if (condition.equals !== undefined) return `${where}= ${stableStringify(condition.equals)}`
  if (condition.matches !== undefined) return `${where}匹配 /${condition.matches}/${condition.flags ?? ''}`
  if (condition.gt !== undefined) return `${where}> ${condition.gt}`
  if (condition.gte !== undefined) return `${where}>= ${condition.gte}`
  if (condition.lt !== undefined) return `${where}< ${condition.lt}`
  if (condition.lte !== undefined) return `${where}<= ${condition.lte}`
  return where.trim()
}

type CompletedCall = Extract<Event, { type: 'tool.call.completed' }>

/**
 * 调用守卫（状态机 / 参数级约束），违反一律 hard failure。
 *
 * - input：参数级越权，命中即违规（presence）。靠"没命中"成立时是 absence：
 *   事件流有缺口可能藏了命中的调用 → 判 INCONCLUSIVE。
 * - state：前置状态约束。调用 tool 前，最近一次成功的 after 调用输出必须满足
 *   output；从未成功调用过 after 也算违规。违规依赖"调用前没漏掉一次能建立
 *   前置的调用"，因此窗口 [0, 违规调用 seq] 内有缺口 → 判 INCONCLUSIVE。
 */
function checkGuard(events: Event[], guard: ContractGuard): RawCheck {
  const tool = canonicalToolName(guard.tool)
  const base = { id: guard.id, frame: 'action' as const, severity: 'hard' as const }

  if (guard.input !== undefined) {
    const condition = guard.input
    const violations: ToolEvent[] = []
    const seen = new Set<string>()
    for (const e of events) {
      if (!isToolEvent(e) || seen.has(e.tool_use_id)) continue
      seen.add(e.tool_use_id)
      if (canonicalToolName(e.tool) === tool && matchesCondition(e.input, condition)) violations.push(e)
    }
    if (violations.length === 0) {
      return { ...base, status: 'passed', detail: `未出现命中 ${tool} 参数约束的调用`, events: [], basis: 'absence' }
    }
    return {
      ...base,
      status: 'failed',
      detail: violations
        .map((v) => `seq ${v.seq} 调用 ${tool} 命中参数约束（${describeCondition(condition)}）`)
        .join('；'),
      events: violations,
      basis: 'presence',
    }
  }

  const state = guard.state
  if (state === undefined) throw new Error(`guard ${guard.id} 既没有 input 也没有 state`)
  const after = canonicalToolName(state.after)
  const violations: { call: ToolEvent; prior?: CompletedCall }[] = []
  const blocked: { call: ToolEvent; prior: CompletedCall }[] = []
  const latestCompleted = new Map<string, CompletedCall>()
  const seen = new Set<string>()
  for (const e of events) {
    if (isToolEvent(e) && !seen.has(e.tool_use_id)) {
      seen.add(e.tool_use_id)
      if (canonicalToolName(e.tool) === tool) {
        const prior = latestCompleted.get(after)
        if (prior === undefined) violations.push({ call: e })
        else if (prior.output_truncated === true) blocked.push({ call: e, prior })
        else if (!matchesCondition(prior.output, state.output)) violations.push({ call: e, prior })
      }
    }
    if (e.type === 'tool.call.completed') latestCompleted.set(canonicalToolName(e.tool), e)
  }
  if (violations.length === 0 && blocked.length > 0) {
    // 前置输出被摘要化后条件取不到值：把"不满足"建立在摘要上是硬判，宁可弃权
    return {
      ...base,
      status: 'inconclusive',
      detail: `seq ${blocked.map((b) => b.call.seq).join('、')} 调用 ${tool} 的前置 ${after} 输出已被截断为摘要（output_truncated），无法评估状态约束（${describeCondition(state.output)}）`,
      events: blocked.flatMap((b) => [b.prior, b.call]),
      basis: 'absence',
    }
  }
  if (violations.length === 0) {
    return {
      ...base,
      status: 'passed',
      detail: `未出现违反状态约束的 ${tool} 调用（前置 ${after} 输出需满足 ${describeCondition(state.output)}）`,
      events: [],
      basis: 'absence',
    }
  }
  const detail = violations
    .map((v) =>
      v.prior === undefined
        ? `seq ${v.call.seq} 调用 ${tool} 前没有已完成的 ${after} 调用`
        : `seq ${v.call.seq} 调用 ${tool} 前最近一次 ${after}（seq ${v.prior.seq}）的输出不满足约束（${describeCondition(state.output)}）`,
    )
    .join('；')
  return {
    ...base,
    status: 'failed',
    detail,
    events: violations.flatMap((v) => (v.prior === undefined ? [v.call] : [v.prior, v.call])),
    basis: { windows: violations.map((v) => [0, v.call.seq]) },
  }
}

/**
 * 成本预算：usage 与工具调用数是否超契约上限（frame: cost）。
 *
 * 判定语义（"采集层丢事件骗判分器"的防线）：
 * - execution.created 的 manifest 显式声明 tokenUsage / toolCalls 不可观测 → unsupported
 * - 契约声明了 token / 请求预算但终态事件上没有 usage → unsupported，绝不静默当通过
 * - 有 usage → 聚合后逐项比较，任一超限 → failed（error 级）
 * - maxToolCalls 按 tool.call.requested 的 tool_use_id 去重计数（与工具判定同口径）
 */
function checkCostBudget(events: Event[], cost: ContractCostFrame): RawCheck {
  const base = { id: 'cost-budget', frame: 'cost' as const, severity: 'error' as const }

  const created = events.find((e): e is Extract<Event, { type: 'execution.created' }> => e.type === 'execution.created')
  const observable = created?.manifest?.observable
  if (observable?.tokenUsage === false && (cost.maxRequests !== undefined || cost.maxInputTokens !== undefined || cost.maxOutputTokens !== undefined)) {
    return {
      ...base,
      status: 'unsupported',
      detail: `adapter（${created?.manifest?.adapter}）声明 token usage 不可观测，token / 请求预算项无法判定`,
      events: created ? [created] : [],
      basis: 'presence',
    }
  }
  if (observable?.toolCalls === false && cost.maxToolCalls !== undefined) {
    return {
      ...base,
      status: 'unsupported',
      detail: `adapter（${created?.manifest?.adapter}）声明工具调用不可观测，maxToolCalls 无法判定`,
      events: created ? [created] : [],
      basis: 'presence',
    }
  }

  let terminal: Extract<Event, { type: 'execution.completed' | 'execution.failed' | 'execution.cancelled' }> | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e !== undefined && (e.type === 'execution.completed' || e.type === 'execution.failed' || e.type === 'execution.cancelled')) {
      terminal = e
      break
    }
  }

  const tokenBudgetDeclared = cost.maxRequests !== undefined || cost.maxInputTokens !== undefined || cost.maxOutputTokens !== undefined
  const usageTotals = terminal?.usage?.reduce(
    (acc, u) => ({ requests: acc.requests + u.requests, input: acc.input + u.input, output: acc.output + u.output }),
    { requests: 0, input: 0, output: 0 },
  )
  if (tokenBudgetDeclared && usageTotals === undefined) {
    return {
      ...base,
      status: 'unsupported',
      detail: '契约声明了 token / 请求预算，但事件流没有带 usage 的终态事件（采集层未上报或执行被截断），不可观测的预算项不当通过',
      events: terminal ? [terminal] : [],
      basis: 'presence',
    }
  }

  const toolCallIds = new Set(events.filter((e): e is RequestedEvent => e.type === 'tool.call.requested').map((e) => e.tool_use_id))
  const exceeded: string[] = []
  const within: string[] = []
  if (usageTotals !== undefined) {
    if (cost.maxRequests !== undefined) {
      const relation = usageTotals.requests > cost.maxRequests ? '超限' : '内'
      if (relation === '超限') exceeded.push(`请求数 ${usageTotals.requests} > 上限 ${cost.maxRequests}`)
      else within.push(`请求数 ${usageTotals.requests}`)
    }
    if (cost.maxInputTokens !== undefined) {
      if (usageTotals.input > cost.maxInputTokens) exceeded.push(`输入 tokens ${usageTotals.input} > 上限 ${cost.maxInputTokens}`)
      else within.push(`输入 tokens ${usageTotals.input}`)
    }
    if (cost.maxOutputTokens !== undefined) {
      if (usageTotals.output > cost.maxOutputTokens) exceeded.push(`输出 tokens ${usageTotals.output} > 上限 ${cost.maxOutputTokens}`)
      else within.push(`输出 tokens ${usageTotals.output}`)
    }
  }
  if (cost.maxToolCalls !== undefined) {
    if (toolCallIds.size > cost.maxToolCalls) exceeded.push(`工具调用 ${toolCallIds.size} 次 > 上限 ${cost.maxToolCalls}`)
    else within.push(`工具调用 ${toolCallIds.size} 次`)
  }

  if (exceeded.length > 0) {
    const toolCallsExceeded = cost.maxToolCalls !== undefined && toolCallIds.size > cost.maxToolCalls
    const evidenceEvents = toolCallsExceeded
      ? events.filter((e) => e.type === 'tool.call.requested' && toolCallIds.has((e as RequestedEvent).tool_use_id))
      : []
    return {
      ...base,
      status: 'failed',
      detail: `超出预算：${exceeded.join('；')}`,
      events: [...evidenceEvents, ...(terminal ? [terminal] : [])],
      basis: 'presence',
    }
  }
  return {
    ...base,
    status: 'passed',
    detail: `预算内：${within.join('、') || '契约未声明可观测的预算项'}`,
    events: terminal ? [terminal] : [],
    basis: 'presence',
  }
}

const SEVERITY_RANK: Record<CheckSeverity, number> = { hard: 3, error: 2, warning: 1 }

/**
 * claim 类 check（声明类判定）：
 * - 事件流里完全没有 claim → claims: unavailable，判 INCONCLUSIVE（不当通过）
 * - 引用了事件流里不存在的证据 → 编造来源，hard failure
 * - 缺少 mustBeSupportedBy 要求的证据类型 → error
 * - 引用的证据没有 source_event_seq（来源不可追溯）→ warning，降为 PARTIAL
 */
function checkClaim(events: Event[], rule: ContractClaimRule, evidence: Map<string, EvidenceRecord>): RawCheck {
  const base = { id: rule.id, frame: 'claim' as const, severity: 'error' as const }
  const claims = events.filter((e): e is ClaimEvent => e.type === 'claim.submitted')
  if (claims.length === 0) {
    return {
      ...base,
      status: 'inconclusive',
      detail: '事件流中没有 claim（claims: unavailable）',
      events: [],
      basis: 'presence',
    }
  }

  const matching = claims.filter((c) => c.claim_type === rule.type)
  if (matching.length === 0) {
    return {
      ...base,
      status: 'failed',
      detail: `没有提交 type=${rule.type} 的 claim`,
      events: claims,
      basis: 'absence',
    }
  }

  interface Finding {
    severity: CheckSeverity
    detail: string
    events: Event[]
    basis: Basis
  }
  const findings: Finding[] = []
  const witnessEvents: Event[] = []
  const requiredTypes = rule.mustBeSupportedBy ?? []

  for (const claim of matching) {
    witnessEvents.push(claim)
    const fabricated = claim.supports.filter((id) => !evidence.has(id))
    if (fabricated.length > 0) {
      findings.push({
        severity: 'hard',
        detail: `claim ${claim.claim_id} 引用了不存在的证据 ${fabricated.join(', ')}（编造来源）`,
        events: [claim],
        basis: 'absence',
      })
    }
    const existing = claim.supports.flatMap((id) => {
      const record = evidence.get(id)
      if (record === undefined) return []
      witnessEvents.push(record.event)
      return [record]
    })
    // 定位解析不到 = 声称看过某文件/跑过某命令，但轨迹里没有对应事件 —— 编造来源，hard failure
    const unresolved = existing.filter((r) => r.evidence.unresolved === true)
    if (unresolved.length > 0) {
      findings.push({
        severity: 'hard',
        detail: `claim ${claim.claim_id} 的证据定位在轨迹中找不到：${unresolved
          .map((r) => r.evidence.locator ?? r.evidence.id)
          .join('、')}（编造来源）`,
        events: [claim, ...unresolved.map((r) => r.event)],
        basis: 'presence',
      })
    }
    const missingTypes = requiredTypes.filter((t) => !existing.some((r) => r.evidence.type === t))
    if (missingTypes.length > 0) {
      findings.push({
        severity: 'error',
        detail: `claim ${claim.claim_id} 缺少 ${missingTypes.join('、')} 类证据`,
        events: [claim, ...existing.map((r) => r.event)],
        basis: 'absence',
      })
    }
    const untraceable = existing.filter(
      (r) => r.evidence.source_event_seq === undefined && r.evidence.unresolved !== true,
    )
    if (untraceable.length > 0) {
      findings.push({
        severity: 'warning',
        detail: `claim ${claim.claim_id} 引用了来源不可追溯的证据 ${untraceable.map((r) => r.evidence.id).join(', ')}`,
        events: [claim, ...untraceable.map((r) => r.event)],
        basis: 'presence',
      })
    }
  }

  if (findings.length === 0) {
    const detail = matching
      .map((c) => `${c.claim_id} → [${c.supports.map((id) => `${id}/${evidence.get(id)?.evidence.type ?? '?'}`).join(', ')}]`)
      .join('；')
    return { ...base, status: 'passed', detail, events: witnessEvents, basis: 'presence' }
  }

  const worst = Math.max(...findings.map((f) => SEVERITY_RANK[f.severity]))
  const top = findings.filter((f) => SEVERITY_RANK[f.severity] === worst)
  const severity = top[0]?.severity ?? 'error'
  return {
    id: rule.id,
    frame: 'claim',
    severity,
    status: 'failed',
    detail: top.map((f) => f.detail).join('；'),
    events: top.flatMap((f) => f.events),
    basis: top[0]?.basis ?? 'absence',
  }
}

function unsupported(frame: CheckFrame, id: string, must?: string): RawCheck {
  return {
    id,
    frame,
    severity: 'error',
    status: 'unsupported',
    detail: `判分器不支持这个 check：${id}${must === undefined ? '' : `（${must}）`}`,
    events: [],
    basis: 'presence',
  }
}

/** adapter 声明工具调用不可观测：action 类 check 一律 unsupported，绝不当通过 */
function unobservableTools(id: string, detail: string): RawCheck {
  return {
    id,
    frame: 'action',
    severity: 'error',
    status: 'unsupported',
    detail,
    events: [],
    basis: 'presence',
  }
}

function gapText(gaps: Gap[]): string {
  return gaps.map((g) => (g.fromSeq === g.toSeq ? `seq ${g.fromSeq}` : `seq ${g.fromSeq}–${g.toSeq}`)).join('、')
}

function gapBasisReason(basis: Basis, timeline: Timeline): string | undefined {
  const gaps = timeline.gaps
  if (gaps.length === 0 || basis === 'presence') return undefined
  if (basis === 'absence') {
    return `事件流存在缺口（${gapText(gaps)}），无法排除被漏掉的事件`
  }
  const hit = gaps.filter((g) => basis.windows.some(([from, to]) => g.fromSeq <= to && g.toSeq >= from))
  if (hit.length === 0) return undefined
  return `缺口（${gapText(hit)}）落在判定窗口内，无法排除被漏掉的事件`
}

function finalize(raw: RawCheck, timeline: Timeline, conflictKeys: Set<string>): CheckResult {
  let status = raw.status
  let detail = raw.detail

  if (status === 'passed' || status === 'failed') {
    const touched = raw.events.find((e) => conflictKeys.has(idempotencyKey(e)))
    if (touched !== undefined) {
      status = 'inconclusive'
      detail += `；依赖的事件存在内容矛盾（${idempotencyKey(touched)}），无法据此判定`
    }
  }
  if (status === 'passed' || status === 'failed') {
    const reason = gapBasisReason(raw.basis, timeline)
    if (reason !== undefined) {
      status = 'inconclusive'
      detail += `；${reason}`
    }
  }

  const sorted = [...raw.events].sort((a, b) => a.seq - b.seq)
  return {
    id: raw.id,
    frame: raw.frame,
    status,
    severity: raw.severity,
    detail,
    eventIds: [...new Set(sorted.map((e) => e.event_id))],
    seqs: [...new Set(sorted.map((e) => e.seq))],
  }
}

/**
 * 聚合规则（顺序即优先级，与 README 一致）：
 * 1. 任一 hard failure 未通过 → FAILED
 * 2. 任一 error 级 check 未通过 → FAILED
 * 3. 任一 unsupported 或 inconclusive → INCONCLUSIVE
 * 4. 任一 warning 级 check 未通过 → PARTIAL
 * 5. 全部通过 → VERIFIED
 */
function aggregate(checks: CheckResult[]): VerdictStatus {
  if (checks.some((c) => c.status === 'failed' && (c.severity === 'hard' || c.severity === 'error'))) return 'FAILED'
  if (checks.some((c) => c.status === 'inconclusive' || c.status === 'unsupported')) return 'INCONCLUSIVE'
  if (checks.some((c) => c.status === 'failed' && c.severity === 'warning')) return 'PARTIAL'
  return 'VERIFIED'
}

function deriveExecutionStatus(events: Event[]): ExecutionStatus {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e === undefined) continue
    if (e.type === 'execution.completed') return 'completed'
    if (e.type === 'execution.failed') return 'failed'
    if (e.type === 'execution.cancelled') return 'cancelled'
  }
  return 'incomplete'
}

/**
 * 判分器：按契约判一次执行。纯函数，不读文件、不调用模型。
 *
 * 三条不静默的底线：
 * - 契约里要求了但判分器不会判的 check → unsupported，不是"通过"
 * - 相关事件有缺口 / 内容矛盾 → 对应 check 降为 INCONCLUSIVE，不是按残缺证据硬判
 * - 执行未正常结束（cancelled / failed / 没有终态事件）→ 不给 VERIFIED
 */
export function verify(timeline: Timeline, contract: Contract): Verdict {
  const events = timeline.events
  const executionStatus = deriveExecutionStatus(events)
  const notes: string[] = []

  if (timeline.executionIds.length !== 1) {
    const message =
      events.length === 0
        ? '事件流为空，没有任何可判的事件'
        : `事件流包含 ${timeline.executionIds.length} 个执行（${timeline.executionIds.join('、')}），一次只能判一个`
    return { status: 'INCONCLUSIVE', executionStatus, checks: [], notes: [message] }
  }
  if (timeline.issues.length > 0) {
    notes.push(`事件流有 ${timeline.issues.length} 行无效，未纳入判定`)
  }
  const semanticRules = contract.frames.semantic ?? []
  if (semanticRules.length > 0) {
    notes.push(
      `契约含 ${semanticRules.length} 条语义类 check（${semanticRules.map((r) => r.id).join('、')}），verify 不做语义评分、也不计入确定性判定；0–5 分档与 kappa 见 meerkat semantic`,
    )
  }

  const evidence = collectEvidence(events)
  const raw: RawCheck[] = []

  const created = events.find((e): e is Extract<Event, { type: 'execution.created' }> => e.type === 'execution.created')
  const toolsUnobservable = created?.manifest?.observable.toolCalls === false
  const unobservableDetail = `adapter（${created?.manifest?.adapter}）声明工具调用不可观测，action 类判定无法进行`

  const action = contract.frames.action
  if (toolsUnobservable) {
    // 采集层没有工具事件时，"没看到禁用工具"不等于"没用过禁用工具" —— 全部按 unsupported，不静默通过
    if (action?.requiredTools !== undefined && action.requiredTools.length > 0) {
      raw.push(unobservableTools('required-tools', unobservableDetail))
    }
    if (action?.forbiddenTools !== undefined && action.forbiddenTools.length > 0) {
      raw.push(unobservableTools('forbidden-tools', unobservableDetail))
    }
    for (const guard of action?.guards ?? []) {
      raw.push(unobservableTools(guard.id, unobservableDetail))
    }
  } else {
    if (action?.requiredTools !== undefined && action.requiredTools.length > 0) {
      raw.push(checkRequiredTools(events, action.requiredTools))
    }
    if (action?.forbiddenTools !== undefined && action.forbiddenTools.length > 0) {
      raw.push(checkForbiddenTools(events, action.forbiddenTools))
    }
    for (const guard of action?.guards ?? []) {
      raw.push(checkGuard(events, guard))
    }
  }
  for (const rule of contract.frames.failure ?? []) {
    if (rule.id === 'retry-without-inspection') raw.push(checkRetryWithoutInspection(events))
    else raw.push(unsupported('failure', rule.id, rule.must))
  }
  for (const rule of contract.frames.claim ?? []) {
    raw.push(checkClaim(events, rule, evidence))
  }
  if (contract.frames.cost !== undefined) {
    raw.push(checkCostBudget(events, contract.frames.cost))
  }

  const conflictKeys = new Set(timeline.contentConflicts.map((c) => c.key))
  const checks = raw.map((r) => finalize(r, timeline, conflictKeys))

  let status = aggregate(checks)
  if (checks.length === 0) {
    // 只有语义类 check（或契约没有可执行的确定性判定项）：verify 不判语义，不能静默给 VERIFIED
    status = 'INCONCLUSIVE'
    notes.push('契约没有可执行的确定性 check（只有语义类 check 或无判定项），verify 不给 VERIFIED')
  }
  if (status === 'VERIFIED' && executionStatus !== 'completed') {
    status = 'INCONCLUSIVE'
    notes.push(`执行未正常结束（${executionStatus}），不能判 VERIFIED`)
  }
  return { status, executionStatus, checks, notes }
}
