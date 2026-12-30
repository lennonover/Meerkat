import { createHash } from 'node:crypto'
import type { Event, JsonValue } from '@meerkat-labs/core'

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

export function timeOf(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

/** 事件体（去掉由导入器统一分配的 base 字段） */
export type EventBody = Event extends infer E
  ? E extends Event
    ? Omit<E, 'schema_version' | 'event_id' | 'execution_id' | 'seq' | 't'>
    : never
  : never

// ---------------------------------------------------------------------------
// 隐私与体积：脱敏 + 大对象摘要（R2.5）
// ---------------------------------------------------------------------------

export interface RedactionRule {
  name: string
  pattern: string
  flags?: string
}

export interface RedactionRules {
  version: string
  rules: RedactionRule[]
}

/**
 * 内置脱敏规则（builtin-v1）。导入时显式传入才启用 —— 默认不动原文，
 * 因为脱敏是有损操作，必须让使用者知情选择，而不是静默改写录像。
 */
export const DEFAULT_REDACT_RULES: RedactionRules = {
  version: 'builtin-v1',
  rules: [
    { name: 'openai-style-key', pattern: 'sk-[A-Za-z0-9_-]{16,}', flags: 'g' },
    { name: 'bearer-token', pattern: 'Bearer\\s+[A-Za-z0-9._~+/-]{12,}', flags: 'gi' },
    { name: 'aws-access-key', pattern: 'AKIA[0-9A-Z]{16}', flags: 'g' },
    {
      name: 'private-key',
      pattern: '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----',
      flags: 'g',
    },
    {
      // 捕获组保留字段名，只掩掉值
      name: 'secret-fields',
      pattern: '("(?:password|passwd|secret|token|api_?key|access_?token|refresh_?token|authorization)"\\s*:\\s*)"[^"]{4,}"',
      flags: 'gi',
    },
  ],
}

export interface CompiledRedaction {
  version: string
  apply(value: string): string
}

export function compileRedaction(rules: RedactionRules): CompiledRedaction {
  const compiled = rules.rules.map((r) => {
    const regex = new RegExp(r.pattern, r.flags)
    // 捕获组数量：加一个空候选分支后 exec 返回的组数减 1
    const groupCount = (new RegExp(`${regex.source}|`).exec('')?.length ?? 1) - 1
    return { regex, name: r.name, groupCount }
  })
  return {
    version: rules.version,
    // 规则带捕获组时保留组内容（如 secret-fields 保留字段名），只掩掉其余部分
    apply: (value) =>
      compiled.reduce(
        (acc, { regex, name, groupCount }) =>
          acc.replace(regex, (...args: unknown[]) => {
            // args = [match, p1, p2, ..., offset, string]；p1 是第一个捕获组
            const g1 = groupCount >= 1 ? args[1] : undefined
            return typeof g1 === 'string' ? `${g1}[REDACTED:${name}]` : `[REDACTED:${name}]`
          }),
        value,
      ),
  }
}

function redactJson(value: JsonValue, compiled: CompiledRedaction): JsonValue {
  if (typeof value === 'string') return compiled.apply(value)
  if (Array.isArray(value)) return value.map((v) => redactJson(v, compiled))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactJson(v, compiled)
    return out
  }
  return value
}

/** 会被脱敏的载荷字段（结构性字段如 event_id / tool / digest 不动） */
const REDACTED_FIELDS = ['prompt', 'input', 'output', 'error', 'reason', 'last_message'] as const

/**
 * 对事件流做脱敏：字符串字段与 JSON 载荷逐值应用规则；execution.created
 * 记录规则版本（redaction.version），审计方由此知道"这份录像被哪一版规则看过"。
 */
export function redactEvents(events: Event[], compiled: CompiledRedaction): Event[] {
  return events.map((e) => {
    const next: Record<string, unknown> = { ...e }
    for (const field of REDACTED_FIELDS) {
      const v = next[field]
      if (typeof v === 'string') next[field] = compiled.apply(v)
      else if (v !== undefined && v !== null && typeof v === 'object') next[field] = redactJson(v as JsonValue, compiled)
    }
    if (next.claim !== undefined) {
      const claim = next.claim as Record<string, unknown>
      if (typeof claim.content === 'string') next.claim = { ...claim, content: compiled.apply(claim.content) }
    }
    if (next.evidence !== undefined && isObject(next.evidence)) {
      const evidence = { ...next.evidence }
      if (typeof evidence.summary === 'string') evidence.summary = compiled.apply(evidence.summary)
      next.evidence = evidence
    }
    if (e.type === 'execution.created') next.redaction = { version: compiled.version }
    return next as Event
  })
}

/** 摘要形态里保留的原文前缀长度 */
const SUMMARY_CHARS = 500

/**
 * 大对象保护：output 序列化超过 maxChars 时只存 digest + 摘要。
 * digest 对"被截断前的完整原文"计算 —— 之后能校验"摘要对应哪份原文"，
 * 但拿不回被截掉的部分；output_truncated 让消费方（verify / locate）知道
 * 这不是完整输出，必须降级而不是硬判。
 */
export function truncateToolOutputs(
  events: Event[],
  maxChars: number,
): { events: Event[]; truncatedCount: number } {
  if (maxChars <= 0) return { events, truncatedCount: 0 }
  let truncatedCount = 0
  const out = events.map((e) => {
    if (e.type !== 'tool.call.completed' || e.output_truncated === true) return e
    const serialized = JSON.stringify(e.output) ?? ''
    if (serialized.length <= maxChars) return e
    truncatedCount++
    const digest = createHash('sha256').update(serialized).digest('hex')
    return {
      ...e,
      output: { summary: serialized.slice(0, SUMMARY_CHARS), truncated: true },
      output_truncated: true,
      output_digest: `sha256:${digest}`,
    } as Event
  })
  return { events: out, truncatedCount: truncatedCount }
}
