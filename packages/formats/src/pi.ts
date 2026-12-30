import { canonicalToolName, type Event, type JsonValue, type ModelUsage } from '@meerkat-labs/core'
import { CLAIM_TOOL_NAME, parseClaimArgs } from './claim.js'
import { resolveEvidence, type TrailRecord } from './locate.js'
import { compileRedaction, isObject, num, redactEvents, str, timeOf, truncateToolOutputs, type EventBody } from './util.js'
import type { ImportOptions, ImportResult } from './types.js'

/**
 * pi coding agent 的 session JSONL → Meerkat 事件流。
 *
 * pi 不需要 hook：session 文件本身就是单源记录，每条 entry 自带毫秒时间戳、
 * model、usage（一条 assistant 消息＝一次 API 请求，usage 不重复）、
 * toolResult 的 isError。注意事项：
 * - 工具名是小写（bash / read / edit / write），导入时归一成规范名
 * - session 是树（parentId），这里只取"最后一条 entry 沿 parentId 回溯到根"的主链；
 *   其它分支 / compaction 记 notes 跳过
 * - report_claim 是 claim 通道，映射成 evidence.added + claim.submitted，
 *   不算工具调用（不进 action 统计）
 */

type PiEntry = Record<string, unknown>

interface UsageAcc {
  requests: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** 提取 text 内容块拼成的文本；content 是字符串时原样返回 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

export function importPiSession(text: string, options: ImportOptions = {}): ImportResult {
  const notes: string[] = []
  const records: PiEntry[] = []
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed === '') return
    try {
      const value: unknown = JSON.parse(trimmed)
      if (isObject(value)) {
        records.push(value)
      } else {
        notes.push(`第 ${index + 1} 行不是 JSON 对象，已跳过`)
      }
    } catch {
      notes.push(`第 ${index + 1} 行不是合法 JSON，已跳过`)
    }
  })

  const header = records.find((r) => r.type === 'session')
  if (header === undefined) throw new Error('不是 pi session 文件：找不到 type="session" 的记录')
  const sid = str(header.id) ?? 'unknown'
  const cwd = str(header.cwd)
  const entries = records.filter((r) => r.type !== 'session')

  // 主链：最后一条 entry 沿 parentId 回溯到根，再反转成时间顺序
  const byId = new Map<string, PiEntry>()
  for (const e of entries) {
    const id = str(e.id)
    if (id !== undefined) byId.set(id, e)
  }
  const leaf = [...entries].reverse().find((e) => str(e.id) !== undefined)
  const chain: PiEntry[] = []
  const visited = new Set<string>()
  let cursor: PiEntry | undefined = leaf
  while (cursor !== undefined) {
    const id = str(cursor.id)
    if (id !== undefined) {
      if (visited.has(id)) {
        notes.push(`主链出现环路（${id}），已截断`)
        break
      }
      visited.add(id)
    }
    chain.unshift(cursor)
    const parentId = str(cursor.parentId)
    cursor = parentId === undefined ? undefined : byId.get(parentId)
  }
  const excluded = entries.length - chain.length
  if (excluded > 0) notes.push(`选了 ${chain.length} 条主链记录，另有 ${excluded} 条不在主链上（分支等）已跳过`)

  let model: string | undefined
  for (const e of chain) {
    if (e.type === 'model_change' && typeof e.modelId === 'string') {
      model = e.modelId
      break
    }
  }
  if (model === undefined) {
    for (const e of chain) {
      const msg = isObject(e.message) ? e.message : undefined
      if (msg !== undefined && msg.role === 'assistant' && typeof msg.model === 'string') {
        model = msg.model
        break
      }
    }
  }

  const execution_id = `exec_pi_${sid}`
  let seq = 0
  const events: Event[] = []

  function push(event_id: string, t: number, body: EventBody): Event {
    const event = { schema_version: 1, event_id, execution_id, seq: ++seq, t, ...body } as Event
    events.push(event)
    return event
  }

  const headerT = timeOf(header.timestamp) ?? 0
  let lastT = headerT
  push(`evt_pi_start_${sid}`, headerT, {
    type: 'execution.created',
    harness: 'pi',
    cwd,
    model,
    source: 'pi-session',
  })

  const trail: TrailRecord[] = []
  const pending = new Map<string, { tool: string; input: unknown }>()
  const emittedEvidence = new Set<string>()
  const usageByModel = new Map<string, UsageAcc>()
  let totalRequests = 0
  let claims = 0
  let terminal = false

  function usageSnapshot(): ModelUsage[] | undefined {
    if (totalRequests === 0) return undefined
    return [...usageByModel.entries()].map(([m, u]) => ({
      model: m,
      requests: u.requests,
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
    }))
  }

  function emitClaim(callId: string, t: number, args: unknown): void {
    const parsed = parseClaimArgs(args)
    if ('error' in parsed) {
      push(`evt_pi_err_${callId}`, t, { type: 'adapter.error', message: `report_claim 参数不合法：${parsed.error}` })
      notes.push(`report_claim（${callId}）参数不合法：${parsed.error}`)
      return
    }
    const { claim } = parsed
    // 只回查 claim 之前已经发生的工具调用
    const drafts = resolveEvidence(claim.evidence, trail, cwd)
    for (const draft of drafts) {
      if (emittedEvidence.has(draft.id)) continue
      emittedEvidence.add(draft.id)
      push(`evt_pi_ev_${draft.id.replace(/^ev_/, '')}`, t, {
        type: 'evidence.added',
        evidence: {
          id: draft.id,
          type: draft.type,
          digest: draft.digest,
          summary: draft.summary,
          locator: draft.locator,
          source_event_seq: draft.source_event_seq,
          unresolved: draft.unresolved,
        },
      })
    }
    push(`evt_pi_claim_${callId}`, t, {
      type: 'claim.submitted',
      claim_id: `claim_${callId}`,
      claim_type: claim.claim_type,
      content: claim.content,
      supports: [...new Set(drafts.map((d) => d.id))],
    })
    claims += 1
  }

  for (const entry of chain) {
    const t = timeOf(entry.timestamp) ?? lastT
    const entryId = str(entry.id) ?? `entry_${seq + 1}`
    const type = str(entry.type)

    if (type === 'model_change' || type === 'thinking_level_change') continue
    if (type === 'compaction') {
      notes.push('主链包含 compaction 记录，已跳过（被压缩的历史不在事件流里）')
      continue
    }
    if (type !== 'message') {
      notes.push(`未知 entry 类型 ${String(type)}（${entryId}），已跳过`)
      continue
    }

    const message = isObject(entry.message) ? entry.message : undefined
    if (message === undefined) continue
    const role = str(message.role)

    if (role === 'system') continue

    if (role === 'user') {
      push(`evt_pi_prompt_${entryId}`, t, { type: 'task.input', prompt: textOf(message.content) })
      lastT = t
      continue
    }

    if (role === 'assistant') {
      const usage = isObject(message.usage) ? message.usage : undefined
      if (usage !== undefined) {
        const modelName = str(message.model) ?? model ?? 'unknown'
        const acc = usageByModel.get(modelName) ?? {
          requests: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }
        acc.requests += 1
        acc.input += num(usage.input)
        acc.output += num(usage.output)
        acc.cacheRead += num(usage.cacheRead)
        acc.cacheWrite += num(usage.cacheWrite)
        usageByModel.set(modelName, acc)
        totalRequests += 1
      }

      const blocks = Array.isArray(message.content) ? message.content : []
      const toolCalls = blocks.filter((b): b is Record<string, unknown> => isObject(b) && b.type === 'toolCall')
      for (const call of toolCalls) {
        const callId = str(call.id)
        const name = str(call.name)
        if (callId === undefined || name === undefined) {
          notes.push(`entry ${entryId} 的 toolCall 缺少 id/name，已跳过`)
          continue
        }
        const args: unknown = call.arguments ?? {}
        if (name === CLAIM_TOOL_NAME) {
          emitClaim(callId, t, args)
          continue
        }
        const tool = canonicalToolName(name)
        pending.set(callId, { tool, input: args })
        push(`evt_pi_req_${callId}`, t, {
          type: 'tool.call.requested',
          tool_use_id: callId,
          tool,
          input: args as JsonValue,
        })
      }

      if (toolCalls.length === 0) {
        const stop = str(message.stopReason)
        if (stop === 'toolUse') {
          lastT = t
          continue
        }
        const usageList = usageSnapshot()
        terminal = true
        if (stop === undefined || stop === 'stop') {
          push(`evt_pi_done_${entryId}`, t, {
            type: 'execution.completed',
            last_message: textOf(message.content),
            usage: usageList,
          })
        } else if (stop === 'aborted') {
          push(`evt_pi_cancel_${entryId}`, t, {
            type: 'execution.cancelled',
            reason: `stopReason=${stop}`,
            usage: usageList,
          })
        } else {
          push(`evt_pi_fail_${entryId}`, t, {
            type: 'execution.failed',
            error: `stopReason=${stop}`,
            usage: usageList,
          })
        }
      }
      lastT = t
      continue
    }

    if (role === 'toolResult') {
      const toolName = str(message.toolName) ?? ''
      if (toolName === CLAIM_TOOL_NAME) {
        lastT = t
        continue
      }
      const callId = str(message.toolCallId)
      if (callId === undefined) {
        notes.push(`entry ${entryId} 的 toolResult 缺少 toolCallId，已跳过`)
        continue
      }
      const call = pending.get(callId)
      pending.delete(callId)
      const tool = call?.tool ?? canonicalToolName(toolName === '' ? 'unknown' : toolName)
      const input: unknown = call?.input ?? {}
      const resultText = textOf(message.content)
      const failed = message.isError === true
      const resultEvent = failed
        ? push(`evt_pi_res_${callId}`, t, {
            type: 'tool.call.failed',
            tool_use_id: callId,
            tool,
            input: input as JsonValue,
            error: resultText,
          })
        : push(`evt_pi_res_${callId}`, t, {
            type: 'tool.call.completed',
            tool_use_id: callId,
            tool,
            input: input as JsonValue,
            output: { text: resultText },
          })
      trail.push({ seq: resultEvent.seq, tool, input, text: resultText, failed, toolUseId: callId })
      lastT = t
      continue
    }

    notes.push(`entry ${entryId} 的 message.role=${String(role)} 不认识，已跳过`)
  }

  if (!terminal) notes.push('事件流没有终态事件（执行未正常结束），验证不会给出 VERIFIED')
  if (claims === 0) {
    notes.push('本次执行没有调用 report_claim —— claim 维度会判 INCONCLUSIVE（需要加载 claim 扩展）')
  }

  // R2.5：脱敏在前（digest / 摘要对脱敏后的内容计算），大对象摘要在后
  const processed = applyImportPrivacy(events, options, notes)
  return { events: processed, notes }
}

/** 导入收尾：脱敏 → 大 output 摘要化。两个导入器共用同一顺序。 */
export function applyImportPrivacy(events: Event[], options: ImportOptions, notes: string[]): Event[] {
  let result = events
  if (options.redact !== undefined) {
    result = redactEvents(result, compileRedaction(options.redact))
    notes.push(`已按规则 ${options.redact.version} 脱敏`)
  }
  if (options.maxOutputChars !== undefined) {
    const { events: truncated, truncatedCount } = truncateToolOutputs(result, options.maxOutputChars)
    result = truncated
    if (truncatedCount > 0) {
      notes.push(`${truncatedCount} 条工具输出超过 ${options.maxOutputChars} 字符，只存 digest + 摘要（output_truncated）`)
    }
  }
  return result
}
