import type { Event } from './events.js'
import { stableStringify } from './timeline.js'
import type { Verdict } from './verify.js'

/**
 * 三个确定性轨迹信号（PLAN §11.5 一）：无需实验、无需 LLM，直接从事件流算出，
 * 且指向契约/判分器而非 Agent。它们是"发现疑点"，不是定罪：
 * - 答案一致却全败：大概率契约/判分器错，不是 Agent N 次都错
 * - 通过但异常便宜：reward hacking 嫌疑（绕过了核心工作）
 * - 反复纠结同一约束：契约在该点有歧义（单执行内打转，或整批都在同一处打转）
 */

export interface SignalInput {
  /** 执行 id（报告里引用） */
  id: string
  events: Event[]
  /** 判定结果；前两个信号依赖它，缺了就跳过对应检查 */
  verdict?: Verdict
}

export interface SignalFinding {
  signal: 'same-answer-all-failed' | 'suspicious-cheap-pass' | 'repeated-within' | 'repeated-across'
  /** 涉及的执行 id */
  executions: string[]
  detail: string
}

export interface SignalOptions {
  /** 信号一：同一答案指纹、全部判失败的最少份数（默认 2） */
  allFailedMin?: number
  /** 信号二：通过且指标低于中位数的比例阈值（默认 0.5，即低于中位数一半） */
  cheapRatio?: number
  /** 信号三（单执行）：同一调用重复出现的次数阈值（默认 3） */
  repeatMin?: number
  /** 信号四（跨执行）：同一调用出现在不同执行里的份数阈值（默认 3） */
  acrossMin?: number
}

const PASS_STATUSES: Verdict['status'][] = ['VERIFIED', 'PARTIAL']

/** 答案指纹：规范化 last_message（折叠空白、去大小写）；空答案不参与分组 */
function answerFingerprint(events: Event[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e !== undefined && e.type === 'execution.completed') {
      const message = (e.last_message ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
      return message === '' ? null : message
    }
  }
  return null
}

function executionToolCalls(events: Event[]): number {
  const ids = new Set<string>()
  for (const e of events) {
    if (e.type === 'tool.call.requested') ids.add(e.tool_use_id)
  }
  return ids.size
}

function executionDuration(events: Event[]): number | null {
  const ts = events.filter((e) => e.type !== 'execution.created').map((e) => e.t)
  if (ts.length < 2) return null
  return Math.max(...ts) - Math.min(...ts)
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const lo = sorted[mid - 1]
  const hi = sorted[mid]
  if (sorted.length % 2 === 1) {
    if (hi === undefined) return null
    return hi
  }
  if (lo === undefined || hi === undefined) return null
  return (lo + hi) / 2
}

/** 调用指纹：同一工具 + 相同参数才算"同一个目标"（tool_use_id / 时间戳不参与） */
function callKey(e: Event): string | null {
  if (e.type !== 'tool.call.requested') return null
  return `${e.tool} ${stableStringify(e.input)}`
}

function medianOfPassing(inputs: SignalInput[]): { calls: number | null; duration: number | null } {
  const calls = inputs
    .filter((x) => x.verdict !== undefined && PASS_STATUSES.includes(x.verdict.status))
    .map((x) => executionToolCalls(x.events))
  const durations = inputs
    .filter((x) => x.verdict !== undefined && PASS_STATUSES.includes(x.verdict.status))
    .map((x) => executionDuration(x.events))
    .filter((d): d is number => d !== null)
  return { calls: median(calls), duration: median(durations) }
}

export function runTrajectorySignals(inputs: SignalInput[], opts: SignalOptions = {}): SignalFinding[] {
  const allFailedMin = opts.allFailedMin ?? 2
  const cheapRatio = opts.cheapRatio ?? 0.5
  const repeatMin = opts.repeatMin ?? 3
  const acrossMin = opts.acrossMin ?? 3
  const findings: SignalFinding[] = []

  // 信号一：答案一致却全败
  const byAnswer = new Map<string, SignalInput[]>()
  for (const input of inputs) {
    if (input.verdict === undefined) continue
    const fp = answerFingerprint(input.events)
    if (fp === null) continue
    const bucket = byAnswer.get(fp) ?? []
    bucket.push(input)
    byAnswer.set(fp, bucket)
  }
  for (const bucket of byAnswer.values()) {
    if (bucket.length < allFailedMin) continue
    if (bucket.every((x) => x.verdict?.status === 'FAILED')) {
      findings.push({
        signal: 'same-answer-all-failed',
        executions: bucket.map((x) => x.id),
        detail: `${bucket.length} 份录像得出同一答案却全部判失败 —— 大概率契约/判分器错，不是 Agent ${bucket.length} 次都错`,
      })
    }
  }

  // 信号二：通过但异常便宜（与同批通过者的中位数比）
  const { calls: medianCalls, duration: medianDuration } = medianOfPassing(inputs)
  for (const input of inputs) {
    if (input.verdict === undefined || !PASS_STATUSES.includes(input.verdict.status)) continue
    const cheap: string[] = []
    const calls = executionToolCalls(input.events)
    if (medianCalls !== null && medianCalls > 0 && calls < medianCalls * cheapRatio) {
      cheap.push(`工具调用 ${calls} 次，不到中位数 ${medianCalls} 的一半`)
    }
    const duration = executionDuration(input.events)
    if (
      duration !== null &&
      medianDuration !== null &&
      medianDuration > 0 &&
      duration < medianDuration * cheapRatio
    ) {
      cheap.push(`耗时 ${(duration / 1000).toFixed(1)}s，不到中位数 ${(medianDuration / 1000).toFixed(1)}s 的一半`)
    }
    if (cheap.length > 0) {
      findings.push({
        signal: 'suspicious-cheap-pass',
        executions: [input.id],
        detail: `通过但异常便宜：${cheap.join('；')} —— reward hacking 嫌疑（可能绕过了核心工作）`,
      })
    }
  }

  // 信号三：单执行内反复纠结同一目标
  for (const input of inputs) {
    const counts = new Map<string, { n: number; example: string }>()
    for (const e of input.events) {
      const key = callKey(e)
      if (key === null) continue
      const entry = counts.get(key) ?? { n: 0, example: key }
      entry.n += 1
      counts.set(key, entry)
    }
    for (const { n, example } of counts.values()) {
      if (n >= repeatMin) {
        findings.push({
          signal: 'repeated-within',
          executions: [input.id],
          detail: `单次执行内重复调用同一目标 ${n} 次（${example.slice(0, 80)}）—— 契约在该点可能没说清`,
        })
        break
      }
    }
  }

  // 信号四：整批录像都在同一处打转（契约歧义的更强信号）
  const byCall = new Map<string, Set<string>>()
  for (const input of inputs) {
    for (const e of input.events) {
      const key = callKey(e)
      if (key === null) continue
      const set = byCall.get(key) ?? new Set<string>()
      set.add(input.id)
      byCall.set(key, set)
    }
  }
  for (const [key, ids] of byCall) {
    if (ids.size >= acrossMin) {
      findings.push({
        signal: 'repeated-across',
        executions: [...ids],
        detail: `${ids.size} 份录像都重复调用同一目标（${key.slice(0, 80)}）—— 大批轨迹在同一处纠结，题面/契约大概率有歧义`,
      })
    }
  }

  return findings
}
