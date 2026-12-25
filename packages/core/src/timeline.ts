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

export interface Gap {
  fromSeq: number
  toSeq: number
}

export interface Duplicate {
  key: string
  seqs: number[]
}

export interface SeqConflict {
  executionId: string
  seq: number
  keys: string[]
}

export interface Timeline {
  executionIds: string[]
  /** 已去重、按 (t, seq) 排序 */
  events: Event[]
  gaps: Gap[]
  duplicates: Duplicate[]
  seqConflicts: SeqConflict[]
  issues: ParseIssue[]
  firstT: number | null
  lastT: number | null
  durationMs: number | null
  counts: Partial<Record<EventType, number>>
}

/**
 * 从解析结果构建时间线：去重、排序、找缺口、找序号冲突。
 *
 * 缺口必须显式暴露而不是被抹平 —— 判定引擎要靠它把相关 check 判成 INCONCLUSIVE，
 * 而不是当成"这些事件本来就不存在"。
 */
export function buildTimeline(parsed: ParseResult): Timeline {
  const issues = [...parsed.issues]
  const kept = new Map<string, Event>()
  const dupSeqs = new Map<string, number[]>()
  const keysBySlot = new Map<string, { executionId: string; seq: number; keys: Set<string> }>()

  for (const e of parsed.events) {
    const key = idempotencyKey(e)
    const first = kept.get(key)
    if (first) {
      const list = dupSeqs.get(key)
      if (list) list.push(e.seq)
      else dupSeqs.set(key, [e.seq])
      continue
    }
    kept.set(key, e)

    const slot = `${e.execution_id}#${e.seq}`
    const entry = keysBySlot.get(slot)
    if (entry) entry.keys.add(key)
    else keysBySlot.set(slot, { executionId: e.execution_id, seq: e.seq, keys: new Set([key]) })
  }

  const events = [...kept.values()].sort((a, b) => a.t - b.t || a.seq - b.seq)

  const duplicates: Duplicate[] = [...dupSeqs.entries()].map(([key, seqs]) => {
    const first = kept.get(key)
    return { key, seqs: first ? [first.seq, ...seqs] : seqs }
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
    if (runStart !== null) gaps.push({ fromSeq: runStart, toSeq: max })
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
    seqConflicts,
    issues,
    firstT: first ? first.t : null,
    lastT: last ? last.t : null,
    durationMs: first && last ? last.t - first.t : null,
    counts,
  }
}
