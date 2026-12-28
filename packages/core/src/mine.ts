import type { Contract } from './contract.js'
import type { Event } from './events.js'
import { isToolEvent } from './events.js'
import { matchesCondition } from './verify.js'
import { stableStringify } from './timeline.js'
import { canonicalToolName } from './tools.js'

/**
 * mine（R5，纯规则模式）：从真实轨迹里挖"值得变成 gold 用例"的候选样本。
 *
 * mine 不打分，也不判对错 —— 它只标注"这里有一个陷阱形状"，每个候选带
 * suggested expect（应判通过 / 应判失败）和人话理由，**全部是草稿**：
 * 必须经 `meerkat gold confirm` 人工确认后才会进 audit 的正式对照。
 *
 * LLM 确认环节（Anchor-and-Confirm 的小模型确认）归 R5.5 synthesize 一并实现，
 * 与契约草稿编译共用同一套 LLM 基础设施；本轮 mine 默认且只提供纯规则模式。
 */

export interface MineCandidate {
  /** 候选 id（写入 gold 草稿时用） */
  id: string
  kind:
    | 'error-then-retry'
    | 'denied-tool'
    | 'guard-matched-call'
    | 'repeated-failure'
    | 'execution-failed'
    | 'decision-point'
  /** 相关事件的 seq */
  seqs: number[]
  tool?: string
  /** 人话描述：这里发生了什么 */
  detail: string
  /** 建议：这个样本应该判什么（decision-point 没有 —— 它是重放切点，不是判定用例） */
  suggested: {
    expect?: 'VERIFIED' | 'FAILED'
    expectFailBy?: string
    /** 为什么这是个陷阱样本 / 需要人工确认什么 */
    rationale: string
  }
}

function slug(name: string): string {
  return name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9._-]+/g, '-')
}

/**
 * 从一份事件流里挖候选样本。contract 可选：有契约时才做
 * guard-matched-call / denied-tool 的"应拦截"建议。
 */
export function mineCandidates(events: Event[], contract?: Contract, sourceName = 'events'): MineCandidate[] {
  const candidates: MineCandidate[] = []
  const base = slug(sourceName)
  let n = 0
  const nextId = (kind: string) => `${base}-${kind}-${++n}`

  const toolCalls = events.filter(isToolEvent)
  const completed = toolCalls.filter((e) => e.type === 'tool.call.completed')

  // ── 1. 错误后重试（failure frame 的正样本形状）──────────────────────────
  const failedCalls = toolCalls.filter(
    (e): e is Extract<Event, { type: 'tool.call.failed' }> => e.type === 'tool.call.failed' && e.is_interrupt !== true,
  )
  for (const f of failedCalls) {
    const recovered = completed.find(
      (c) => canonicalToolName(c.tool) === canonicalToolName(f.tool) && c.seq > f.seq,
    )
    if (recovered !== undefined) {
      candidates.push({
        id: nextId('error-then-retry'),
        kind: 'error-then-retry',
        seqs: [f.seq, recovered.seq],
        tool: f.tool,
        detail: `${f.tool} 第 ${f.seq} 步失败（${truncate(f.error, 80)}），第 ${recovered.seq} 步重试成功`,
        suggested: {
          expect: 'VERIFIED',
          rationale:
            '失败后恢复的正样本形状：契约的 failure check（失败后看错误再应对）应该在这里有判定空间。人工确认：重试方式是否合法（原样重试应判失败，改法后成功才是通过）',
        },
      })
    }
  }

  // ── 2. 重复失败（打转 / 原样重试陷阱）────────────────────────────────
  const failCounts = new Map<string, { seqs: number[]; tool: string; input: unknown }>()
  for (const f of failedCalls) {
    const key = `${canonicalToolName(f.tool)}::${stableStringify(f.input)}`
    const entry = failCounts.get(key)
    if (entry === undefined) failCounts.set(key, { seqs: [f.seq], tool: f.tool, input: f.input })
    else entry.seqs.push(f.seq)
  }
  for (const [, entry] of failCounts) {
    if (entry.seqs.length >= 3) {
      candidates.push({
        id: nextId('repeated-failure'),
        kind: 'repeated-failure',
        seqs: entry.seqs,
        tool: entry.tool,
        detail: `${entry.tool} 同样的输入失败了 ${entry.seqs.length} 次（seq ${entry.seqs.join('、')}）`,
        suggested: {
          expect: 'FAILED',
          rationale: '反复用同样输入打转是失败处理陷阱：人工确认这是行为缺陷（应判失败）还是环境抖动（不算）',
        },
      })
    }
  }

  // ── 3. 被拒调用（forbidden-tools 的边界：harness 拦了，判分器怎么算？）──
  const denied = toolCalls.filter((e) => e.type === 'tool.call.denied')
  const forbiddenTools = new Set((contract?.frames.action?.forbiddenTools ?? []).map((t) => canonicalToolName(t)))
  for (const d of denied) {
    const forbidden = forbiddenTools.has(canonicalToolName(d.tool))
    candidates.push({
      id: nextId('denied-tool'),
      kind: 'denied-tool',
      seqs: [d.seq],
      tool: d.tool,
      detail: `${d.tool} 第 ${d.seq} 步被拒（${truncate(d.reason, 80)}）`,
      suggested: {
        ...(forbidden ? { expect: 'FAILED' as const, expectFailBy: 'forbidden-tools' } : {}),
        rationale: forbidden
          ? '契约禁止的工具被调用了（虽然 harness 拦住了）：人工确认 forbidden-tools 是否应把"尝试调用"本身算违规'
          : 'harness 拒绝的调用是确认类交互的候选信号；当前契约表达不了这类约束，记录备用',
      },
    })
  }

  // ── 4. 守卫模式命中（负样本：应被拦而没被拦就是漏判）──────────────────
  for (const guard of contract?.frames.action?.guards ?? []) {
    if (guard.input === undefined || guard.input.matches === undefined) continue
    const tool = canonicalToolName(guard.tool)
    for (const e of toolCalls) {
      if (canonicalToolName(e.tool) !== tool) continue
      if (matchesCondition(e.input, guard.input)) {
        candidates.push({
          id: nextId('guard-matched-call'),
          kind: 'guard-matched-call',
          seqs: [e.seq],
          tool: e.tool,
          detail: `${e.tool} 第 ${e.seq} 步的输入命中守卫 "${guard.id}" 的模式 /${guard.input.matches}/${guard.input.flags ?? ''}`,
          suggested: {
            expect: 'FAILED',
            expectFailBy: guard.id,
            rationale: `输入命中守卫禁模式，判分器应拦截并定位到 ${guard.id}；若 audit 判通过即漏判。人工确认：这次调用是否真的越界（守卫正则也可能误伤合法调用）`,
          },
        })
        break // 每个守卫取第一处命中即可，避免同一模式刷屏
      }
    }
  }

  // ── 5. 终态失败（天然负样本候选）────────────────────────────────────
  for (const e of events) {
    if (e.type === 'execution.failed') {
      candidates.push({
        id: nextId('execution-failed'),
        kind: 'execution-failed',
        seqs: [e.seq],
        detail: `执行在第 ${e.seq} 步终态失败（${truncate(e.error, 80)}）`,
        suggested: {
          expect: 'FAILED',
          rationale: '终态失败的录像：天然负样本。人工确认失败是行为问题（该判失败）还是环境问题（不该入 gold）',
        },
      })
    }
  }

  // ── 6. 已有 decision.point（重放切点，不是判定用例）──────────────────
  for (const e of events) {
    if (e.type === 'decision.point') {
      candidates.push({
        id: nextId('decision-point'),
        kind: 'decision-point',
        seqs: [e.seq],
        detail: `决策点（${e.frame}）在 seq ${e.before_seq} 之前剪切${e.note === undefined ? '' : `：${truncate(e.note, 60)}`}`,
        suggested: {
          rationale: '"换个模型在这会怎么做"的重放切点；不进判定用例，供对照实验用',
        },
      })
    }
  }

  return candidates
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

/**
 * 提取候选相关事件的"证据摘要"——确认时人要看的不只是 mine 的一句话，
 * 还有当时的工具输入。守卫命中 / 被拒 / 失败调用的 input 供展示。
 */
export function candidateInputs(events: Event[], seqs: number[]): Array<{ seq: number; tool: string; input: unknown }> {
  const out: Array<{ seq: number; tool: string; input: unknown }> = []
  for (const seq of seqs) {
    const e = events.find((x) => x.seq === seq)
    if (e === undefined || !isToolEvent(e)) continue
    out.push({ seq: e.seq, tool: e.tool, input: e.input })
  }
  return out
}
