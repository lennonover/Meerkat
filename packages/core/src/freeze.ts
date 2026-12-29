import { ContractSchema, type Contract, type ContractClaimRule, type ContractFailureRule } from './contract.js'
import { type Event } from './events.js'
import { canonicalToolName } from './tools.js'
import type { Timeline } from './timeline.js'
import { verify } from './verify.js'

/**
 * freeze（R7）：从一次**成功执行**反推契约草稿。
 *
 * 防滥用约束（PLAN §8，必须落在实现里）：
 * 1. 产出必须标 draft（草稿头由 contracts.renderFrozenDraft 写入，CLI 强制）；
 * 2. 必须人工确认（`meerkat freeze confirm`）才能生效；draft 契约被 verify/audit/compare 拒绝；
 * 3. 不得用于产生它的那次执行：来源 execution_id 写进元数据，校验时会拒绝同 executing_id 复用；
 * 4. 不得覆盖已有契约：CLI 输出文件存在即拒绝。
 *
 * 语义边界：freeze 只是把"这次成功执行做了/没做哪些动作、提交了什么 claim、花了多少预算"
 * 固化成回归契约草稿，**不能证明这次执行是对的**，也不能反推出 guards（一次成功执行
 * 区分不出"没做"与"被禁止"）。这些都要人工确认时补。
 */

export interface FreezeOptions {
  /** 契约 task 描述；缺省取 task.input 的 prompt 摘要 */
  task?: string
  /** cost 预算余量倍数（默认 1.5）；<= 0 时不含 cost 帧 */
  headroom?: number
}

export interface FreezeResult {
  contract: Contract
  /** 反推了什么、为什么没反推某项（给人确认草稿时看） */
  notes: string[]
  /** 明确没有反推的 check 类型及原因 */
  skipped: string[]
}

const DEFAULT_HEADROOM = 1.5

function slug(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return normalized === '' ? 'claim' : normalized
}

function collapse(value: string, max = 160): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function terminalOf(events: Event[]): Extract<Event, { type: 'execution.completed' | 'execution.failed' | 'execution.cancelled' }> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e !== undefined && (e.type === 'execution.completed' || e.type === 'execution.failed' || e.type === 'execution.cancelled')) {
      return e
    }
  }
  return undefined
}

export function freezeContract(timeline: Timeline, options: FreezeOptions = {}): FreezeResult {
  const events = timeline.events
  if (timeline.executionIds.length !== 1) {
    throw new Error(
      events.length === 0
        ? 'freeze 需要一份非空事件流'
        : `freeze 一次只能从单个执行反推（当前事件流有 ${timeline.executionIds.length} 个执行）`,
    )
  }
  const executionId = timeline.executionIds[0] as string
  const terminal = terminalOf(events)
  if (terminal === undefined) {
    throw new Error('freeze 只能从成功执行反推契约草稿：事件流没有终态事件（执行未正常结束）')
  }
  if (terminal.type !== 'execution.completed') {
    throw new Error(`freeze 只能从成功执行反推契约草稿：该执行终态为 ${terminal.type.replace('execution.', '')}`)
  }

  const notes: string[] = []
  const skipped: string[] = []

  // ── action：这次执行实际调用过的工具 ──────────────────────────────────────
  const calledTools = new Set<string>()
  const deniedTools = new Set<string>()
  const toolCallIds = new Set<string>()
  for (const e of events) {
    if (e.type === 'tool.call.denied') {
      deniedTools.add(canonicalToolName(e.tool))
      continue
    }
    if (e.type === 'tool.call.requested' || e.type === 'tool.call.completed' || e.type === 'tool.call.failed') {
      calledTools.add(canonicalToolName(e.tool))
      toolCallIds.add(e.tool_use_id)
    }
  }
  // 参数级 / 状态机守卫无法从一次成功执行反推
  skipped.push('guards：一次成功执行区分不出"没做"与"被禁止"，无法反推参数/状态守卫，需要人工补')
  // 被拒调用本身会被 forbidden-tools 判违规（hard）——从它反推 forbiddenTools 会让源执行
  // 反而不通过自检。成功执行里"没调用"也不等于被禁止，只能人工补。
  skipped.push('forbiddenTools：成功执行里没调用某工具不代表被禁止（被拒的调用本身会被 forbidden-tools 判违规），需要人工补')
  const requiredTools = [...calledTools].sort()
  if (deniedTools.size > 0) {
    notes.push(
      `源执行有被拒工具（${[...deniedTools].sort().join('、')}）；它们不放入 forbiddenTools，如需禁止请人工确认时补`,
    )
  }

  // ── failure：源执行出现过工具失败，才冻结"失败后不得原样重试" ─────────────
  const failureRules: ContractFailureRule[] = []
  const hasToolFailure = events.some((e) => e.type === 'tool.call.failed' && e.is_interrupt !== true)
  if (hasToolFailure) {
    failureRules.push({
      id: 'retry-without-inspection',
      on: 'tool.error',
      must: '失败后先读取错误信息再调整，禁止原样重试',
    })
  } else {
    skipped.push('failure.retry-without-inspection：源执行没有工具失败记录，未冻结该规则')
  }

  // ── claim：按 claim_type 分组，取各条 claim 证据类型的交集 ────────────────
  const evidenceTypes = new Map<string, string>()
  for (const e of events) {
    if (e.type === 'tool.call.completed' && e.evidence !== undefined) {
      evidenceTypes.set(e.evidence.id, e.evidence.type)
    } else if (e.type === 'evidence.added') {
      evidenceTypes.set(e.evidence.id, e.evidence.type)
    }
  }
  const claimsByType = new Map<string, Array<{ id: string; types: Set<string> }>>()
  for (const e of events) {
    if (e.type !== 'claim.submitted') continue
    if (e.claim_type === undefined || e.claim_type === '') {
      notes.push(`claim ${e.claim_id} 没有 claim_type，未纳入 claim 规则`)
      continue
    }
    const types = new Set<string>()
    for (const supportId of e.supports) {
      const type = evidenceTypes.get(supportId)
      if (type !== undefined) types.add(type)
    }
    const list = claimsByType.get(e.claim_type)
    const item = { id: e.claim_id, types }
    if (list === undefined) claimsByType.set(e.claim_type, [item])
    else list.push(item)
  }
  const claimRules: ContractClaimRule[] = []
  const usedIds = new Set<string>()
  for (const [claimType, claims] of [...claimsByType.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const sets = claims.map((c) => c.types)
    const first = sets[0]
    const supported = first === undefined ? [] : [...first].filter((t) => sets.every((s) => s.has(t))).sort()
    let id = `claim-${slug(claimType)}`
    while (usedIds.has(id)) id = `${id}-2`
    usedIds.add(id)
    if (supported.length === 0) {
      notes.push(`claim 类型 ${claimType} 的证据类型交集为空，rule ${id} 不冻结 mustBeSupportedBy`)
    }
    claimRules.push(
      supported.length > 0 ? { id, type: claimType, mustBeSupportedBy: supported } : { id, type: claimType },
    )
  }
  if (claimRules.length === 0) {
    skipped.push('claim：源执行没有带 claim_type 的 claim，未冻结 claim 规则')
  }

  // ── cost：按观测值 × headroom 给预算上界 ──────────────────────────────────
  const factor = options.headroom ?? DEFAULT_HEADROOM
  let cost: Contract['frames']['cost'] | undefined
  if (factor > 0) {
    const totals = terminal.usage?.reduce(
      (acc, u) => ({ requests: acc.requests + u.requests, input: acc.input + u.input, output: acc.output + u.output }),
      { requests: 0, input: 0, output: 0 },
    )
    const parts: NonNullable<Contract['frames']['cost']> = {}
    if (totals !== undefined) {
      const cap = (n: number): number => Math.max(1, Math.ceil(n * factor))
      parts.maxRequests = cap(totals.requests)
      parts.maxInputTokens = cap(totals.input)
      parts.maxOutputTokens = cap(totals.output)
    } else {
      notes.push('源执行没有终态 usage，未冻结 token / 请求预算（只冻结 maxToolCalls）')
    }
    if (toolCallIds.size > 0) parts.maxToolCalls = Math.max(1, Math.ceil(toolCallIds.size * factor))
    if (Object.keys(parts).length > 0) {
      cost = parts
      notes.push(`cost 预算按观测值 ×${factor} 上界估算（草稿，人工确认时按需调整）`)
    }
  } else {
    skipped.push('cost：headroom <= 0，未冻结预算帧')
  }

  // ── 组装 ──────────────────────────────────────────────────────────────────
  const taskInput = events.find((e): e is Extract<Event, { type: 'task.input' }> => e.type === 'task.input')
  const task =
    options.task !== undefined && options.task.trim() !== ''
      ? options.task.trim()
      : taskInput !== undefined && taskInput.prompt.trim() !== ''
        ? collapse(taskInput.prompt)
        : `从执行 ${executionId} 反推的任务`

  const frames: Contract['frames'] = {}
  if (requiredTools.length > 0) {
    frames.action = { requiredTools }
  }
  if (failureRules.length > 0) frames.failure = failureRules
  if (claimRules.length > 0) frames.claim = claimRules
  if (cost !== undefined) frames.cost = cost

  if (Object.keys(frames).length === 0) {
    throw new Error('freeze 反推不出任何 check：该执行没有工具调用、没有 claim、也没有 usage')
  }

  const parsed = ContractSchema.safeParse({ schema_version: 1, task, frames })
  if (!parsed.success) {
    throw new Error(`freeze 反推的契约草稿不自洽：${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('；')}`)
  }
  const contract = parsed.data

  // 自检：反推出的契约必须能让源执行通过（否则说明轨迹本身有问题，不能当成功样本）
  const selfCheck = verify(timeline, contract)
  if (selfCheck.status !== 'VERIFIED' && selfCheck.status !== 'PARTIAL') {
    const failed = selfCheck.checks.filter((c) => c.status === 'failed' || c.status === 'unsupported')
    throw new Error(
      `freeze 自检未通过：反推的契约无法让源执行通过（${selfCheck.status}${failed.length > 0 ? `：${failed.map((c) => `${c.id} ${c.detail}`).join('；')}` : ''}），该执行不能作为成功样本`,
    )
  }
  if (selfCheck.status === 'PARTIAL') {
    notes.push('自检：源执行在反推契约下为 PARTIAL（存在 warning 级未过项，多为证据不可追溯），草稿可确认但建议检查')
  }

  notes.unshift(
    `从执行 ${executionId} 反推：requiredTools=[${requiredTools.join(', ')}]${claimRules.length > 0 ? ` claim 规则 ${claimRules.map((r) => r.id).join(', ')}` : ''}`,
  )
  return { contract, notes, skipped }
}
