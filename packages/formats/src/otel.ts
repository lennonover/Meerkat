import { canonicalToolName, type Event, type JsonValue, type ModelUsage } from '@meerkat-labs/core'
import { isObject, str, type EventBody } from './util.js'
import { applyImportPrivacy } from './pi.js'
import type { ImportOptions, ImportResult } from './types.js'

/**
 * OpenTelemetry GenAI span（OTLP JSON 或 JSONL spans）→ Meerkat 事件流。
 *
 * 支持的输入形态（自动识别）：
 * - OTLP JSON 导出：{ resourceSpans: [{ scopeSpans: [{ spans: [...] }] }] }（也兼容旧的
 *   instrumentationLibrarySpans）；顶层可以是单对象、数组，或逐行 JSONL；
 * - 裸 span JSON 数组 / 单 span 对象 / JSONL。
 *
 * 映射约定（OpenTelemetry GenAI semantic conventions）：
 * - 每个 traceId 一个 execution（exec_otel_<traceId>）；根 span（无 parent 或在集合里
 *   找不到 parent）界定执行边界，status.code=ERROR → execution.failed，否则 completed；
 * - `gen_ai.operation.name=execute_tool` 或带 `gen_ai.tool.name` 的 span → tool.call.requested
 *   + completed / failed（输入取 gen_ai.tool.call.arguments，输出取 gen_ai.tool.call.result）；
 * - 带 usage 属性的 span（chat / invoke_agent 等）→ 按模型聚合 usage，挂在终态事件；
 * - task.input ← 根 span 的 gen_ai.prompt / meerkat.prompt，或 gen_ai.user.message 事件。
 *
 * 诚实声明能力（CapabilityManifest）：
 * - OTel GenAI 没有 claim / evidence 语义 → claims=false，claim 维度判 INCONCLUSIVE；
 * - 本次 trace 里没有工具 span 时 toolCalls=false —— 避免把"没采集到工具调用"误判为
 *   "没有调用必需工具"或"没有用禁用工具"（verify 会判 unsupported）。
 */

export interface OtelImportOptions extends ImportOptions {
  /** 只导入指定 traceId（多 trace 文件时用） */
  traceId?: string
}

interface RawSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  startMs: number
  endMs?: number
  attrs: Map<string, unknown>
  events: Array<{ name: string; timeMs?: number; attrs: Map<string, unknown> }>
  error: boolean
  errorMessage?: string
  resource?: Map<string, unknown>
}

// ── OTLP AnyValue / 属性解码 ────────────────────────────────────────────────

function decodeAnyValue(value: unknown): unknown {
  if (!isObject(value)) return value
  if ('stringValue' in value) return value.stringValue
  if ('intValue' in value) {
    const n = typeof value.intValue === 'number' ? value.intValue : Number(value.intValue)
    return Number.isFinite(n) ? n : value.intValue
  }
  if ('doubleValue' in value) {
    const n = typeof value.doubleValue === 'number' ? value.doubleValue : Number(value.doubleValue)
    return Number.isFinite(n) ? n : value.doubleValue
  }
  if ('boolValue' in value) return value.boolValue
  if ('arrayValue' in value) {
    const arr = isObject(value.arrayValue) && Array.isArray(value.arrayValue.values) ? value.arrayValue.values : []
    return arr.map(decodeAnyValue)
  }
  if ('kvlistValue' in value) {
    const list =
      isObject(value.kvlistValue) && Array.isArray(value.kvlistValue.values) ? value.kvlistValue.values : []
    const out: Record<string, unknown> = {}
    for (const item of list) {
      if (isObject(item) && typeof item.key === 'string') out[item.key] = decodeAnyValue(item.value)
    }
    return out
  }
  return undefined
}

function decodeAttributes(attributes: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>()
  if (Array.isArray(attributes)) {
    for (const item of attributes) {
      if (isObject(item) && typeof item.key === 'string') map.set(item.key, decodeAnyValue(item.value))
    }
  } else if (isObject(attributes)) {
    for (const [k, v] of Object.entries(attributes)) map.set(k, decodeAnyValue(v))
  }
  return map
}

function nanosToMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value / 1_000_000)
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    try {
      return Number(BigInt(value) / 1_000_000n)
    } catch {
      return undefined
    }
  }
  return undefined
}

function numberOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return undefined
}

function statusError(span: Record<string, unknown>): { error: boolean; message?: string } {
  const status = isObject(span.status) ? span.status : undefined
  const code = status?.code
  const message = status !== undefined && typeof status.message === 'string' && status.message !== '' ? status.message : undefined
  const error = code === 2 || code === '2' || code === 'ERROR' || code === 'STATUS_CODE_ERROR'
  return { error, message }
}

// ── 输入解析 ────────────────────────────────────────────────────────────────

interface CollectedSpan {
  span: Record<string, unknown>
  resource?: Map<string, unknown>
}

function pushSpansFromResourceSpans(value: unknown, out: CollectedSpan[]): boolean {
  if (!isObject(value) || !Array.isArray(value.resourceSpans)) return false
  for (const rs of value.resourceSpans) {
    if (!isObject(rs)) continue
    const resource = isObject(rs.resource) ? decodeAttributes(rs.resource.attributes) : undefined
    const scopes = Array.isArray(rs.scopeSpans)
      ? rs.scopeSpans
      : Array.isArray(rs.instrumentationLibrarySpans)
        ? rs.instrumentationLibrarySpans
        : []
    for (const scope of scopes) {
      if (!isObject(scope) || !Array.isArray(scope.spans)) continue
      for (const span of scope.spans) {
        if (isObject(span)) out.push({ span, resource })
      }
    }
  }
  return true
}

function looksLikeSpan(value: Record<string, unknown>): boolean {
  return typeof value.spanId === 'string' || typeof value.span_id === 'string'
}

function collectRawSpans(text: string): { spans: CollectedSpan[]; notes: string[] } {
  const notes: string[] = []
  const out: CollectedSpan[] = []
  const trimmed = text.trim()
  if (trimmed === '') return { spans: out, notes }

  const absorb = (value: unknown): boolean => {
    if (Array.isArray(value)) {
      let any = false
      for (const item of value) any = absorb(item) || any
      return any
    }
    if (!isObject(value)) return false
    if (pushSpansFromResourceSpans(value, out)) return true
    if (isObject(value.resourceSpans)) return pushSpansFromResourceSpans({ resourceSpans: value.resourceSpans }, out)
    if (Array.isArray(value.spans)) {
      for (const span of value.spans) if (isObject(span)) out.push({ span })
      return true
    }
    if (looksLikeSpan(value)) {
      out.push({ span: value })
      return true
    }
    return false
  }

  // 先尝试整体 JSON（OTLP 导出 / 数组 / 单 span）
  try {
    const value: unknown = JSON.parse(trimmed)
    if (absorb(value)) return { spans: out, notes }
  } catch {
    // 落到 JSONL
  }

  // 再尝试 JSONL：每行可能是 span、resourceSpans 或它们的数组
  const before = out.length
  trimmed.split('\n').forEach((line, index) => {
    const row = line.trim()
    if (row === '') return
    try {
      const value: unknown = JSON.parse(row)
      if (!absorb(value)) notes.push(`第 ${index + 1} 行不是可识别的 OTel span / resourceSpans，已跳过`)
    } catch {
      notes.push(`第 ${index + 1} 行不是合法 JSON，已跳过`)
    }
  })
  if (out.length === before && notes.length === 0) {
    throw new Error('不是可识别的 OTel 输入：既不是 OTLP JSON（resourceSpans）也不是 span JSONL')
  }
  return { spans: out, notes }
}

function normalizeSpan(collected: CollectedSpan): RawSpan | null {
  const s = collected.span
  const traceId = str(s.traceId) ?? str(s.trace_id)
  const spanId = str(s.spanId) ?? str(s.span_id)
  if (traceId === undefined || traceId === '' || spanId === undefined || spanId === '') return null
  const startMs = nanosToMs(s.startTimeUnixNano ?? s.start_time_unix_nano)
  if (startMs === undefined) return null
  const endMs = nanosToMs(s.endTimeUnixNano ?? s.end_time_unix_nano)
  const status = statusError(s)
  const attrs = decodeAttributes(s.attributes)
  const events = Array.isArray(s.events)
    ? s.events.filter(isObject).map((ev) => ({
        name: typeof ev.name === 'string' ? ev.name : '',
        timeMs: nanosToMs(ev.timeUnixNano ?? ev.time_unix_nano),
        attrs: decodeAttributes(ev.attributes),
      }))
    : []
  const parentRaw = str(s.parentSpanId) ?? str(s.parent_span_id)
  const errorAttr = attrs.get('error.type') ?? attrs.get('error.message')
  return {
    traceId,
    spanId,
    parentSpanId: parentRaw === '' ? undefined : parentRaw,
    name: typeof s.name === 'string' ? s.name : '',
    startMs,
    endMs,
    attrs,
    events,
    error: status.error || errorAttr !== undefined,
    errorMessage: status.message ?? (typeof errorAttr === 'string' ? errorAttr : undefined),
    resource: collected.resource,
  }
}

// ── span → 语义映射 ────────────────────────────────────────────────────────

function parseMaybeJson(value: unknown): JsonValue {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'string') return value as JsonValue
  const trimmed = value.trim()
  if (trimmed === '') return {}
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      return JSON.parse(trimmed) as JsonValue
    } catch {
      // 不是 JSON，按纯文本
    }
  }
  return value
}

function toolSpanName(span: RawSpan): string | undefined {
  const attr = str(span.attrs.get('gen_ai.tool.name'))
  if (attr !== undefined && attr !== '') return attr
  const op = str(span.attrs.get('gen_ai.operation.name'))
  const match = /^(?:execute_tool|tool)[:\s]+(.+)$/i.exec(span.name)
  if (match?.[1] !== undefined && match[1].trim() !== '') return match[1].trim()
  if (op === 'execute_tool' && span.name.trim() !== '') return span.name.trim()
  return undefined
}

function isToolSpan(span: RawSpan, toolName: string | undefined): boolean {
  const op = str(span.attrs.get('gen_ai.operation.name'))
  return op === 'execute_tool' || toolName !== undefined || /^execute_tool(?:[:\s]|$)/i.test(span.name)
}

interface UsageAcc {
  model: string
  requests: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

function addUsage(usage: Map<string, UsageAcc>, span: RawSpan): boolean {
  const input = numberOf(span.attrs.get('gen_ai.usage.input_tokens') ?? span.attrs.get('gen_ai.usage.prompt_tokens'))
  const output = numberOf(span.attrs.get('gen_ai.usage.output_tokens') ?? span.attrs.get('gen_ai.usage.completion_tokens'))
  if (input === undefined && output === undefined) return false
  const model =
    str(span.attrs.get('gen_ai.response.model')) ??
    str(span.attrs.get('gen_ai.request.model')) ??
    'unknown'
  const cacheRead = numberOf(
    span.attrs.get('gen_ai.usage.cache_read.input_tokens') ?? span.attrs.get('gen_ai.usage.cache_read_input_tokens'),
  )
  const cacheWrite = numberOf(
    span.attrs.get('gen_ai.usage.cache_creation.input_tokens') ??
      span.attrs.get('gen_ai.usage.cache_creation_input_tokens'),
  )
  const prev = usage.get(model)
  const acc = prev ?? { model, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  acc.requests += 1
  acc.input += input ?? 0
  acc.output += output ?? 0
  acc.cacheRead += cacheRead ?? 0
  acc.cacheWrite += cacheWrite ?? 0
  usage.set(model, acc)
  return true
}

function promptOf(spans: RawSpan[]): string | undefined {
  for (const span of spans) {
    const direct = str(span.attrs.get('meerkat.prompt')) ?? str(span.attrs.get('gen_ai.prompt'))
    if (direct !== undefined && direct.trim() !== '') return direct
    for (const ev of span.events) {
      if (ev.name !== 'gen_ai.user.message' && ev.name !== 'gen_ai.prompt') continue
      const content = ev.attrs.get('content') ?? ev.attrs.get('gen_ai.prompt')
      if (typeof content === 'string' && content.trim() !== '') return content
    }
  }
  return undefined
}

interface DraftEvent {
  t: number
  order: number
  executionId: string
  id: string
  body: EventBody
}

function buildTraceEvents(traceId: string, spans: RawSpan[], notes: string[]): DraftEvent[] {
  const executionId = `exec_otel_${traceId}`
  const byId = new Map(spans.map((s) => [s.spanId, s]))
  const sorted = [...spans].sort((a, b) => a.startMs - b.startMs || (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0))
  const roots = sorted.filter((s) => s.parentSpanId === undefined || !byId.has(s.parentSpanId))
  const root = roots[0]
  if (root === undefined) {
    notes.push(`trace ${traceId} 找不到根 span（所有 span 都有 parent，可能缺了父 span），跳过`)
    return []
  }
  if (roots.length > 1) {
    notes.push(`trace ${traceId} 有 ${roots.length} 个根 span，以最早的 ${root.spanId} 为执行边界`)
  }

  const drafts: DraftEvent[] = []
  const push = (t: number, order: number, id: string, body: EventBody): void => {
    drafts.push({ t, order, executionId, id, body })
  }

  const usage = new Map<string, UsageAcc>()
  let toolSpanCount = 0
  let modelSpanCount = 0
  let model: string | undefined
  const maxEnd = Math.max(...spans.map((s) => s.endMs ?? s.startMs))

  for (const span of sorted) {
    const toolName = toolSpanName(span)
    if (isToolSpan(span, toolName)) {
      toolSpanCount += 1
      const tool = canonicalToolName(toolName ?? 'unknown')
      const rawArgs = span.attrs.get('gen_ai.tool.call.arguments') ?? span.attrs.get('gen_ai.tool.arguments')
      const input = parseMaybeJson(rawArgs)
      push(span.startMs, 10, `evt_otel_${traceId}_${span.spanId}_req`, {
        type: 'tool.call.requested',
        tool_use_id: span.spanId,
        tool,
        input,
      })
      const end = span.endMs ?? span.startMs
      if (span.error) {
        push(end, 20, `evt_otel_${traceId}_${span.spanId}_res`, {
          type: 'tool.call.failed',
          tool_use_id: span.spanId,
          tool,
          input,
          error: span.errorMessage ?? 'OTel span status=ERROR',
        })
      } else {
        const rawResult =
          span.attrs.get('gen_ai.tool.call.result') ??
          span.attrs.get('gen_ai.tool.result') ??
          span.attrs.get('tool.output') ??
          ''
        push(end, 20, `evt_otel_${traceId}_${span.spanId}_res`, {
          type: 'tool.call.completed',
          tool_use_id: span.spanId,
          tool,
          input,
          output: parseMaybeJson(rawResult),
        })
      }
      continue
    }

    const hadUsage = addUsage(usage, span)
    if (hadUsage) modelSpanCount += 1
    if (model === undefined) {
      model =
        str(span.attrs.get('gen_ai.response.model')) ??
        str(span.attrs.get('gen_ai.request.model')) ??
        undefined
    }
  }

  const traceUsage: ModelUsage[] | undefined =
    modelSpanCount === 0
      ? undefined
      : [...usage.values()].map((u) => ({
          model: u.model,
          requests: u.requests,
          input: u.input,
          output: u.output,
          ...(u.cacheRead > 0 ? { cacheRead: u.cacheRead } : {}),
          ...(u.cacheWrite > 0 ? { cacheWrite: u.cacheWrite } : {}),
        }))

  push(root.startMs, 0, `evt_otel_${traceId}_created`, {
    type: 'execution.created',
    harness: 'otel',
    model,
    source: 'otel-genai',
    manifest: {
      adapter: 'otel-genai',
      version: '1',
      frames: ['action', 'failure'],
      observable: {
        toolCalls: toolSpanCount > 0,
        toolResults: toolSpanCount > 0,
        claims: false,
        modelCalls: modelSpanCount > 0,
        tokenUsage: traceUsage !== undefined,
        fileChanges: false,
      },
      enforce: false,
    },
  })

  const prompt = promptOf(sorted)
  if (prompt !== undefined) {
    push(root.startMs, 5, `evt_otel_${traceId}_task`, { type: 'task.input', prompt })
  }

  if (root.endMs === undefined) {
    notes.push(`trace ${traceId} 的根 span 没有结束时间（执行未正常结束），不伪造终态事件`)
  } else {
    const end = Math.max(root.endMs, maxEnd)
    if (root.error) {
      push(end, 1000, `evt_otel_${traceId}_terminal`, {
        type: 'execution.failed',
        error: root.errorMessage ?? 'OTel root span status=ERROR',
        ...(traceUsage !== undefined ? { usage: traceUsage } : {}),
      })
    } else {
      push(end, 1000, `evt_otel_${traceId}_terminal`, {
        type: 'execution.completed',
        ...(traceUsage !== undefined ? { usage: traceUsage } : {}),
      })
    }
  }

  if (toolSpanCount === 0) {
    notes.push(`trace ${traceId} 未发现工具 span：manifest 声明 toolCalls 不可观测，action 类契约会判 unsupported`)
  }
  notes.push(`trace ${traceId} 的 OTel 数据没有 claim 语义：manifest 声明 claims 不可观测，claim 维度会判 INCONCLUSIVE`)
  return drafts
}

export function importOtelSpans(text: string, options: OtelImportOptions = {}): ImportResult {
  const notes: string[] = []
  const { spans: collected, notes: parseNotes } = collectRawSpans(text)
  notes.push(...parseNotes)

  const rawSpans: RawSpan[] = []
  for (const c of collected) {
    const normalized = normalizeSpan(c)
    if (normalized === null) {
      notes.push('有 span 缺少 traceId / spanId / startTimeUnixNano，已跳过')
      continue
    }
    rawSpans.push(normalized)
  }
  if (rawSpans.length === 0) {
    throw new Error('OTel 输入里没有可用的 span（不是可识别的 OTel 输入：需要 OTLP JSON 的 resourceSpans 或 span JSONL）')
  }

  const traceIds = [...new Set(rawSpans.map((s) => s.traceId))].sort()
  let selected = traceIds
  if (options.traceId !== undefined) {
    selected = traceIds.filter((t) => t === options.traceId)
    if (selected.length === 0) {
      throw new Error(`OTel 输入里没有 traceId=${options.traceId}（现有：${traceIds.join('、')}）`)
    }
    const dropped = traceIds.length - selected.length
    if (dropped > 0) notes.push(`按 --trace 过滤：只导入 ${options.traceId}，跳过另外 ${dropped} 个 trace`)
  } else if (traceIds.length > 1) {
    notes.push(`输入含 ${traceIds.length} 个 trace（${traceIds.length} 个执行）；verify 一次只判一个，可用 --trace <traceId> 选择`)
  }

  const drafts: DraftEvent[] = []
  for (const traceId of selected) {
    const traceSpans = rawSpans.filter((s) => s.traceId === traceId)
    drafts.push(...buildTraceEvents(traceId, traceSpans, notes))
  }

  drafts.sort(
    (a, b) =>
      a.executionId.localeCompare(b.executionId) || a.t - b.t || a.order - b.order || a.id.localeCompare(b.id),
  )
  // seq 在同一执行内按排序后的顺序分配（多 trace 时各自从 1 开始）
  const seqByExec = new Map<string, number>()
  const events: Event[] = drafts.map((d) => {
    const next = (seqByExec.get(d.executionId) ?? 0) + 1
    seqByExec.set(d.executionId, next)
    return {
      schema_version: 1,
      event_id: d.id,
      execution_id: d.executionId,
      seq: next,
      t: d.t,
      ...d.body,
    } as Event
  })

  return { events: applyImportPrivacy(events, options, notes), notes }
}
