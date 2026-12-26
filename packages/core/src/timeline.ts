import { EventSchema, SUPPORTED_SCHEMA_VERSION, isToolEvent, type Event, type EventType } from './events.js'

export interface ParseIssue {
  /** 1-based 行号，方便用户直接定位到文件 */
  line: number
  message: string
}

export interface ParseResult {
  events: Event[]
  issues: ParseIssue[]
}

/**
 * 把 JSONL 文本行解析成事件。纯函数：不读文件、不抛异常。
 *
 * 坏行不会让整体失败 —— 一行损坏只产生一条 issue，其余照常解析。
 * 这条是 P0：Agent 跑到一半被 kill 时，最后一行很可能是半截的。
 */
export function parseEventLines(lines: readonly string[]): ParseResult {
  const events: Event[] = []
  const issues: ParseIssue[] = []

  lines.forEach((raw, index) => {
    const line = index + 1
    const text = raw.trim()
    if (text === '') return

    let json: unknown
    try {
      json = JSON.parse(text)
    } catch (err) {
      issues.push({ line, message: `不是合法 JSON：${(err as Error).message}` })
      return
    }

    const parsed = EventSchema.safeParse(json)
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}：${issue.message}`)
        .join('；')
      issues.push({ line, message: `事件结构不合法：${detail}` })
      return
    }

    if (parsed.data.schema_version !== SUPPORTED_SCHEMA_VERSION) {
      issues.push({
        line,
        message: `不支持的 schema_version ${parsed.data.schema_version}（当前支持 ${SUPPORTED_SCHEMA_VERSION}）`,
      })
      return
    }

    events.push(parsed.data)
  })

  return { events, issues }
}

/**
 * 幂等键。
 *
 * - 有外部稳定标识的（tool_use_id / claim_id / evidence.id）用它们：重试或 resume
 *   重报时 seq 和 event_id 都可能变，只有外部标识不变。
 * - 其余用 event_id。刻意不用 seq —— 两条不同事件占用同一 seq 会被静默当成重复抹掉。
 */
export function idempotencyKey(e: Event): string {
  if (isToolEvent(e)) return `tool:${e.tool_use_id}:${e.type}`
  switch (e.type) {
    case 'claim.submitted':
      return `claim:${e.claim_id}`
    case 'evidence.added':
      return `evidence:${e.evidence.id}`
    case 'decision.point':
      return `decision:${e.frame}:${e.before_seq}`
    default:
      return `event:${e.event_id}`
  }
}

/**
 * 重报时允许变化的字段：event_id / seq / t 由上报方重新分配，不携带业务含义。
 * 其余字段都是内容 —— 内容不同就不是"重复上报"，是矛盾。
 */
const VOLATILE_FIELDS: ReadonlySet<string> = new Set(['event_id', 'seq', 't'])

/** 键排序后的稳定序列化。内容指纹与"相同输入"判定共用它，避免键序不同被当成不同内容。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function contentOf(e: Event): Record<string, unknown> {
  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(e)) {
    if (!VOLATILE_FIELDS.has(k)) rest[k] = v
  }
  return rest
}

/**
 * 内容指纹：去掉易变字段后的稳定序列化。
 *
 * 幂等去重必须比对它 —— 只比对幂等键会把"同一 ID 但内容不同"静默当成重复抹掉。
 * 那正是 seq 幂等键那个 bug 的同类失败模式：把矛盾抹平成重复，比报错更糟。
 */
export function contentFingerprint(e: Event): string {
  return stableStringify(contentOf(e))
}

function differingFields(a: Event, b: Event): string[] {
  const ra = contentOf(a)
  const rb = contentOf(b)
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)])
  return [...keys].filter((k) => stableStringify(ra[k]) !== stableStringify(rb[k])).sort()
}

export interface Gap {
  fromSeq: number
  toSeq: number
}

export interface Duplicate {
  key: string
  seqs: number[]
}

/**
 * 同键但内容不同 —— 这不是重复上报，是矛盾。
 *
 * 幂等的前提是"重报的内容相同"。内容不同却按重复丢掉，会让矛盾静默消失：
 * 同一 evidence.id 出现两个不同 digest，等于证据被改过，而时间线只报"重复 1 处"。
 * 两条都保留，让判定引擎能把它判成 INCONCLUSIVE。
 */
export interface ContentConflict {
  key: string
  /** 每个内容变体的首个 seq */
  seqs: number[]
  /** 变体之间存在差异的字段名 */
  fields: string[]
}

export interface SeqConflict {
  executionId: string
  seq: number
  keys: string[]
}

export interface Timeline {
  executionIds: string[]
  /** 已去重、按 (t, seq) 排序。内容矛盾的事件全部保留 */
  events: Event[]
  gaps: Gap[]
  duplicates: Duplicate[]
  contentConflicts: ContentConflict[]
  seqConflicts: SeqConflict[]
  issues: ParseIssue[]
  firstT: number | null
  lastT: number | null
  durationMs: number | null
  counts: Partial<Record<EventType, number>>
}

/**
 * 从解析结果构建时间线：去重、排序、找缺口、找序号冲突、找内容矛盾。
 *
 * 缺口必须显式暴露而不是被抹平 —— 判定引擎要靠它把相关 check 判成 INCONCLUSIVE，
 * 而不是当成"这些事件本来就不存在"。内容矛盾同理。
 */
export function buildTimeline(parsed: ParseResult): Timeline {
  const issues = [...parsed.issues]
  const kept: Event[] = []
  /** key → 内容指纹 → 该变体的首个事件 */
  const variants = new Map<string, Map<string, Event>>()
  const dupSeqs = new Map<string, number[]>()
  const keysBySlot = new Map<string, { executionId: string; seq: number; keys: Set<string> }>()

  for (const e of parsed.events) {
    const key = idempotencyKey(e)
    const fingerprint = contentFingerprint(e)
    const byFingerprint = variants.get(key)

    if (byFingerprint === undefined) {
      variants.set(key, new Map([[fingerprint, e]]))
      kept.push(e)
    } else {
      const same = byFingerprint.get(fingerprint)
      if (same) {
        // 内容相同 —— 真正的重复上报，丢掉并记录
        const list = dupSeqs.get(key)
        if (list) list.push(e.seq)
        else dupSeqs.set(key, [same.seq, e.seq])
        continue
      }
      // 内容不同 —— 矛盾，两条都留
      byFingerprint.set(fingerprint, e)
      kept.push(e)
    }

    const slot = `${e.execution_id}#${e.seq}`
    const entry = keysBySlot.get(slot)
    if (entry) entry.keys.add(key)
    else keysBySlot.set(slot, { executionId: e.execution_id, seq: e.seq, keys: new Set([key]) })
  }

  const events = kept.sort((a, b) => a.t - b.t || a.seq - b.seq)

  const duplicates: Duplicate[] = [...dupSeqs.entries()].map(([key, seqs]) => ({ key, seqs }))

  const contentConflicts: ContentConflict[] = [...variants.entries()]
    .filter(([, byFingerprint]) => byFingerprint.size > 1)
    .map(([key, byFingerprint]) => {
      const group = [...byFingerprint.values()]
      const fields = new Set<string>()
      const first = group[0] as Event
      for (const other of group.slice(1)) {
        for (const f of differingFields(first, other)) fields.add(f)
      }
      return { key, seqs: group.map((e) => e.seq), fields: [...fields].sort() }
    })

  const seqConflicts: SeqConflict[] = [...keysBySlot.values()]
    .filter((slot) => slot.keys.size > 1)
    .map((slot) => ({ executionId: slot.executionId, seq: slot.seq, keys: [...slot.keys] }))
    .sort((a, b) => a.seq - b.seq)

  const executionIds = [...new Set(events.map((e) => e.execution_id))]
  if (executionIds.length > 1) {
    issues.push({
      line: 0,
      message: `事件流里混入了 ${executionIds.length} 个 execution_id（${executionIds.join(', ')}），时间线应只属于一次执行`,
    })
  }

  // 缺口只在主执行的序号区间内计算，避免多执行混流时误报。
  // 序号集合取自去重之前的原始事件：被去重掉的重复上报仍然占着那个 seq，
  // 它不是"缺失"，只是同一件事报了两遍。
  const primaryId = executionIds[0]
  const primarySeqs = new Set(
    primaryId === undefined ? [] : parsed.events.filter((e) => e.execution_id === primaryId).map((e) => e.seq),
  )
  const gaps: Gap[] = []
  if (primarySeqs.size > 0) {
    const sorted = [...primarySeqs].sort((a, b) => a - b)
    const min = sorted[0] as number
    const max = sorted[sorted.length - 1] as number
    let runStart: number | null = null
    for (let s = min; s <= max; s++) {
      if (primarySeqs.has(s)) {
        if (runStart !== null) {
          gaps.push({ fromSeq: runStart, toSeq: s - 1 })
          runStart = null
        }
      } else if (runStart === null) {
        runStart = s
      }
    }
    // 不需要收尾分支：max 取自实际存在的最大 seq，循环到 s = max 时必然命中，
    // 缺口一定在循环内闭合。尾部缺口在当前模型下不可达。
  }

  const counts: Partial<Record<EventType, number>> = {}
  for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1

  const first = events[0]
  const last = events[events.length - 1]

  return {
    executionIds,
    events,
    gaps,
    duplicates,
    contentConflicts,
    seqConflicts,
    issues,
    firstT: first ? first.t : null,
    lastT: last ? last.t : null,
    durationMs: first && last ? last.t - first.t : null,
    counts,
  }
}
