import { canonicalToolName, type Event, type JsonValue, type ModelUsage } from '@meerkat-labs/core'
import type { ImportOptions, ImportResult } from './types.js'
import { isObject, num, str, timeOf, type EventBody, type RedactionRules } from './util.js'
import { applyImportPrivacy } from './pi.js'

/**
 * Claude Code 导入：hook 原始记录 + transcript（session JSONL）两路合并。
 *
 * 分工（来自两次真实采集实测）：
 * - hook 提供 session 边界与工具边界：SessionStart / UserPromptSubmit /
 *   PreToolUse / PostToolUse / PostToolUseFailure / Stop / SessionEnd。
 *   PostToolUseFailure 的 payload.error 自带 "Exit code N" 与输出。
 * - transcript 补 hook 没有的东西：每条记录带 ISO 毫秒 timestamp（hook payload
 *   完全没有时间戳）、tool_result 的 is_error、assistant 的 message.model 与
 *   message.usage。usage 在同一次 API 响应被拆成的多行里重复出现，必须按
 *   message.id 去重后再聚合。
 *
 * 语义修正（真实采集验证后的结论）：
 * - Stop 只表示一轮回答结束（多轮会触发多次），不映射终态；
 *   终态由 SessionEnd 决定：最后一段 prompt 之后有 Stop → completed，否则 cancelled。
 * - 没有 SessionEnd（kill -9 / 崩溃）→ 不伪造终态，verify 自然封顶 INCONCLUSIVE。
 * - 同一毫秒内按 transcript 行序排（同进程顺序写，是天然全序），不靠 hook 到达序。
 */

export interface ClaudeCodeInput {
  hooksText: string
  /** transcript 文本；缺省时退化为只用 hook（captured_at 当时间、按到达顺序排、无 usage） */
  transcriptText?: string
  /** 工具 output 序列化后超过该字符数只存 digest + 摘要；不传 = 保留原文 */
  maxOutputChars?: number
  /** 脱敏规则；提供后 prompt / input / output / error / claim 内容逐值应用 */
  redact?: RedactionRules
}

/** hook-only 事件在排序里的 order 基数：同一毫秒时排在 transcript 行序之后 */
const HOOK_ORDER_BASE = 1_000_000

interface ToolUseInfo {
  ts: number
  line: number
  name: string
  input: unknown
}

interface ToolResultInfo {
  ts: number
  line: number
  isError: boolean
  text: string
}

interface UserText {
  ts: number
  line: number
  text: string
}

interface TranscriptIndex {
  firstTs: number | undefined
  firstLine: number | undefined
  toolUseById: Map<string, ToolUseInfo>
  toolResultById: Map<string, ToolResultInfo>
  userTexts: UserText[]
  usage: ModelUsage[]
  model: string | undefined
  malformedLines: number
}

function emptyTranscriptIndex(): TranscriptIndex {
  return {
    firstTs: undefined,
    firstLine: undefined,
    toolUseById: new Map(),
    toolResultById: new Map(),
    userTexts: [],
    usage: [],
    model: undefined,
    malformedLines: 0,
  }
}

/** 提取 tool_result / 文本内容里的纯文本 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function buildTranscriptIndex(text: string): TranscriptIndex {
  const index = emptyTranscriptIndex()
  const usageByModel = new Map<string, { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number }>()
  const seenMessageIds = new Set<string>()

  text.split('\n').forEach((raw, line) => {
    const trimmed = raw.trim()
    if (trimmed === '') return
    let value: unknown
    try {
      value = JSON.parse(trimmed)
    } catch {
      index.malformedLines += 1
      return
    }
    if (!isObject(value)) return
    const ts = timeOf(value.timestamp)
    if (ts !== undefined && index.firstTs === undefined) {
      index.firstTs = ts
      index.firstLine = line
    }

    if (value.type === 'assistant' && isObject(value.message)) {
      const msg = value.message
      const model = str(msg.model)
      if (model !== undefined && index.model === undefined) index.model = model
      const msgId = str(msg.id)
      const firstLineOfMessage = msgId === undefined || !seenMessageIds.has(msgId)
      if (firstLineOfMessage) {
        if (msgId !== undefined) seenMessageIds.add(msgId)
        const usage = isObject(msg.usage) ? msg.usage : undefined
        if (usage !== undefined) {
          const name = model ?? 'unknown'
          const acc =
            usageByModel.get(name) ?? { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
          acc.requests += 1
          acc.input += num(usage.input_tokens)
          acc.output += num(usage.output_tokens)
          acc.cacheRead += num(usage.cache_read_input_tokens)
          acc.cacheWrite += num(usage.cache_creation_input_tokens)
          usageByModel.set(name, acc)
        }
      }
      const blocks = Array.isArray(msg.content) ? msg.content : []
      for (const block of blocks) {
        if (!isObject(block) || block.type !== 'tool_use') continue
        const id = str(block.id)
        const name = str(block.name)
        if (id === undefined || name === undefined) continue
        index.toolUseById.set(id, { ts: ts ?? 0, line, name, input: block.input ?? {} })
      }
      return
    }

    if (value.type === 'user' && isObject(value.message)) {
      const content = value.message.content
      if (typeof content === 'string') {
        if (ts !== undefined) index.userTexts.push({ ts, line, text: content })
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObject(block)) continue
          if (block.type === 'tool_result') {
            const id = str(block.tool_use_id)
            if (id === undefined) continue
            index.toolResultById.set(id, {
              ts: ts ?? 0,
              line,
              isError: block.is_error === true,
              text: contentText(block.content),
            })
          } else if (block.type === 'text' && typeof block.text === 'string' && ts !== undefined) {
            index.userTexts.push({ ts, line, text: block.text })
          }
        }
      }
    }
  })

  index.usage = [...usageByModel.entries()].map(([model, u]) => ({ model, ...u }))
  return index
}

interface HookRecord {
  captured_at: number | undefined
  payload: Record<string, unknown>
  arrival: number
}

function parseHooks(text: string, notes: string[]): HookRecord[] {
  const records: HookRecord[] = []
  text.split('\n').forEach((raw, index) => {
    const trimmed = raw.trim()
    if (trimmed === '') return
    let value: unknown
    try {
      value = JSON.parse(trimmed)
    } catch {
      notes.push(`hook 第 ${index + 1} 行不是合法 JSON，已跳过`)
      return
    }
    if (!isObject(value)) {
      notes.push(`hook 第 ${index + 1} 行不是 JSON 对象，已跳过`)
      return
    }
    // 采集格式：{captured_at, payload}；也容忍直接一行 payload
    const payload = isObject(value.payload) ? value.payload : value
    if (typeof payload.hook_event_name !== 'string') {
      notes.push(`hook 第 ${index + 1} 行没有 hook_event_name，已跳过`)
      return
    }
    const capturedAt = typeof value.captured_at === 'number' ? value.captured_at : undefined
    records.push({ captured_at: capturedAt, payload, arrival: index })
  })
  return records
}

function matchUserText(index: TranscriptIndex, prompt: string): UserText | undefined {
  if (prompt === '') return undefined
  const exact = index.userTexts.find((u) => u.text === prompt)
  if (exact !== undefined) return exact
  return index.userTexts.find((u) => u.text.includes(prompt))
}

function stringifyError(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

interface PendingEvent {
  event_id: string
  t: number
  order: number
  body: EventBody
}

export function importClaudeCode(input: ClaudeCodeInput): ImportResult {
  const notes: string[] = []
  const records = parseHooks(input.hooksText, notes)
  const transcriptText = input.transcriptText?.trim() ?? ''
  const hasTranscript = transcriptText !== ''
  const index = hasTranscript ? buildTranscriptIndex(transcriptText) : emptyTranscriptIndex()
  if (index.malformedLines > 0) notes.push(`transcript 有 ${index.malformedLines} 行不是合法 JSON，已跳过`)
  if (!hasTranscript) {
    notes.push('没有 transcript：时间戳只能用 hook 采集时刻 captured_at，排序按到达顺序，也拿不到 model / usage')
  }

  const firstPayload = records[0]?.payload
  const sessionId =
    records.map((r) => str(r.payload.session_id)).find((v) => v !== undefined) ??
    str(firstPayload?.session_id) ??
    'unknown'
  const execution_id = `exec_cc_${sessionId}`
  const cwd = records.map((r) => str(r.payload.cwd)).find((v) => v !== undefined)
  const baseT =
    index.firstTs ?? records.find((r) => r.captured_at !== undefined)?.captured_at ?? 0

  const pending: PendingEvent[] = []
  const unknownHooks = new Set<string>()
  let otherSessions = 0
  let sawSessionStart = false
  let sawSessionEnd = false
  let stopCount = 0
  let turnHasPrompt = false
  let turnHasStop = false
  let lastStopMessage: string | undefined
  let missingInTranscript = 0

  for (const rec of records) {
    const p = rec.payload
    const hook = str(p.hook_event_name) ?? ''
    const sid = str(p.session_id)
    if (sid !== undefined && sid !== sessionId) {
      otherSessions += 1
      continue
    }
    const ct = rec.captured_at ?? baseT
    const hookOrder = HOOK_ORDER_BASE + rec.arrival

    switch (hook) {
      case 'SessionStart': {
        if (sawSessionStart) {
          notes.push('出现多条 SessionStart，只取第一条')
          break
        }
        sawSessionStart = true
        const t = index.firstTs ?? ct
        const order = index.firstTs !== undefined ? (index.firstLine ?? 0) : hookOrder
        pending.push({
          event_id: `evt_cc_start_${sessionId}`,
          t,
          order,
          body: {
            type: 'execution.created',
            harness: 'claude-code',
            cwd,
            model: index.model,
            source: str(p.source) ?? 'hook',
          },
        })
        break
      }

      case 'UserPromptSubmit': {
        turnHasPrompt = true
        turnHasStop = false
        const prompt = typeof p.prompt === 'string' ? p.prompt : ''
        const matched = matchUserText(index, prompt)
        const promptId = str(p.prompt_id) ?? `arrival_${rec.arrival}`
        pending.push({
          event_id: `evt_cc_prompt_${promptId}`,
          t: matched?.ts ?? ct,
          order: matched?.line ?? hookOrder,
          body: { type: 'task.input', prompt },
        })
        break
      }

      case 'PreToolUse': {
        const id = str(p.tool_use_id)
        const name = str(p.tool_name)
        if (id === undefined || name === undefined) {
          notes.push(`PreToolUse 缺少 tool_use_id / tool_name（第 ${rec.arrival + 1} 条 hook），已跳过`)
          break
        }
        const tu = index.toolUseById.get(id)
        if (hasTranscript && tu === undefined) missingInTranscript += 1
        pending.push({
          event_id: `evt_cc_req_${id}`,
          t: tu?.ts ?? ct,
          order: tu?.line ?? hookOrder,
          body: {
            type: 'tool.call.requested',
            tool_use_id: id,
            tool: canonicalToolName(name),
            input: (p.tool_input ?? {}) as JsonValue,
          },
        })
        break
      }

      case 'PostToolUse':
      case 'PostToolUseFailure': {
        const isFailureHook = hook === 'PostToolUseFailure'
        const id = str(p.tool_use_id)
        const name = str(p.tool_name)
        if (id === undefined || name === undefined) {
          notes.push(`${hook} 缺少 tool_use_id / tool_name（第 ${rec.arrival + 1} 条 hook），已跳过`)
          break
        }
        const tool = canonicalToolName(name)
        const toolInput = (p.tool_input ?? {}) as JsonValue
        const tr = index.toolResultById.get(id)
        if (hasTranscript && tr === undefined) missingInTranscript += 1
        const t = tr?.ts ?? ct
        const order = tr?.line ?? hookOrder
        // transcript 的 tool_result.is_error 是补充信号：hook 报 PostToolUse 但 transcript 标了 is_error，也按失败记
        const failed = isFailureHook || tr?.isError === true
        if (failed) {
          const errorText = isFailureHook
            ? typeof p.error === 'string'
              ? p.error
              : stringifyError(p.error ?? tr?.text)
            : tr?.text !== undefined && tr.text !== ''
              ? tr.text
              : stringifyError(p.tool_response)
          pending.push({
            event_id: `evt_cc_fail_${id}`,
            t,
            order,
            body: {
              type: 'tool.call.failed',
              tool_use_id: id,
              tool,
              input: toolInput,
              error: errorText,
              is_interrupt: p.is_interrupt === true,
            },
          })
        } else {
          pending.push({
            event_id: `evt_cc_comp_${id}`,
            t,
            order,
            body: {
              type: 'tool.call.completed',
              tool_use_id: id,
              tool,
              input: toolInput,
              output: (p.tool_response ?? {}) as JsonValue,
            },
          })
        }
        break
      }

      case 'Stop': {
        // 轮边界：不产生终态事件（多轮交互每轮都会触发 Stop）
        stopCount += 1
        turnHasStop = true
        const message = str(p.last_assistant_message)
        if (message !== undefined) lastStopMessage = message
        break
      }

      case 'SessionEnd': {
        if (sawSessionEnd) break
        sawSessionEnd = true
        const usage = index.usage.length > 0 ? index.usage : undefined
        if (turnHasPrompt && turnHasStop) {
          pending.push({
            event_id: `evt_cc_end_${sessionId}`,
            t: ct,
            order: hookOrder,
            body: { type: 'execution.completed', last_message: lastStopMessage, usage },
          })
        } else {
          pending.push({
            event_id: `evt_cc_cancel_${sessionId}`,
            t: ct,
            order: hookOrder,
            body: {
              type: 'execution.cancelled',
              reason: str(p.reason) ?? 'prompt 之后没有 Stop（中途中断）',
              usage,
            },
          })
        }
        break
      }

      default:
        unknownHooks.add(hook)
    }
  }

  // 只有部分 hook 记录（缺 SessionStart）时，用 transcript / 最早时间补出 execution.created
  if (!sawSessionStart) {
    notes.push('没有 SessionStart 记录：execution.created 由 transcript / 最早记录补出')
    pending.push({
      event_id: `evt_cc_start_${sessionId}`,
      t: index.firstTs ?? baseT,
      order: index.firstTs !== undefined ? (index.firstLine ?? 0) : 0,
      body: {
        type: 'execution.created',
        harness: 'claude-code',
        cwd,
        model: index.model,
        source: hasTranscript ? 'transcript-fallback' : 'hook-fallback',
      },
    })
  }

  if (otherSessions > 0) notes.push(`跳过了 ${otherSessions} 条其它 session 的 hook 记录`)
  if (stopCount > 0) notes.push(`Stop ×${stopCount} 只作轮边界，不产生终态事件（终态由 SessionEnd 决定）`)
  if (!sawSessionEnd) notes.push('没有 SessionEnd：执行没有终态事件，验证不会给出 VERIFIED')
  if (missingInTranscript > 0) {
    notes.push(`${missingInTranscript} 条工具 hook 在 transcript 里找不到对应记录，时间戳回退为 captured_at`)
  }
  if (unknownHooks.size > 0) notes.push(`未知 hook 事件已跳过：${[...unknownHooks].join('、')}`)
  notes.push('Claude Code 的 claim 通道尚未接入 —— claim 维度会判 INCONCLUSIVE')

  pending.sort((a, b) => a.t - b.t || a.order - b.order)
  const events: Event[] = pending.map((item, i) => ({
    schema_version: 1,
    event_id: item.event_id,
    execution_id,
    seq: i + 1,
    t: item.t,
    ...item.body,
  }) as Event)

  // R2.5：脱敏在前（digest / 摘要对脱敏后的内容计算），大对象摘要在后
  const privacyOptions: ImportOptions = { maxOutputChars: input.maxOutputChars, redact: input.redact }
  const processed = applyImportPrivacy(events, privacyOptions, notes)
  return { events: processed, notes }
}
