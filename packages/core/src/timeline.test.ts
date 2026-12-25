import { describe, expect, it } from 'vitest'
import {
  buildTimeline,
  contentFingerprint,
  idempotencyKey,
  parseEventLines,
  EventSchema,
  EVENT_TYPES,
  type Event,
} from './index.js'

let counter = 0

function event(partial: Record<string, unknown>): string {
  counter += 1
  return JSON.stringify({
    schema_version: 1,
    event_id: `evt_${counter}`,
    execution_id: 'exec_test',
    seq: 1,
    t: 1000,
    ...partial,
  })
}

describe('parseEventLines', () => {
  it('跳过空行并解析合法事件', () => {
    const result = parseEventLines([
      '',
      event({ type: 'execution.created', harness: 'claude-code' }),
      '   ',
    ])
    expect(result.events).toHaveLength(1)
    expect(result.issues).toHaveLength(0)
  })

  it('坏 JSON 只产生一条 issue，不影响其余行', () => {
    const result = parseEventLines([
      event({ type: 'execution.started' }),
      '{ 半截',
      event({ type: 'execution.completed', seq: 2 }),
    ])
    expect(result.events).toHaveLength(2)
    expect(result.issues).toEqual([expect.objectContaining({ line: 2 })])
  })

  it('结构不合法时给出字段路径', () => {
    const result = parseEventLines([event({ type: 'tool.call.completed', tool_use_id: 'x', tool: 'Bash' })])
    expect(result.events).toHaveLength(0)
    expect(result.issues[0]?.message).toMatch(/input/)
    expect(result.issues[0]?.message).toMatch(/output/)
  })

  it('拒绝未知的 type', () => {
    const result = parseEventLines([event({ type: 'tool.call.exploded' })])
    expect(result.events).toHaveLength(0)
    expect(result.issues[0]?.line).toBe(1)
  })

  it('拒绝不支持的 schema_version', () => {
    const result = parseEventLines([event({ type: 'execution.started', schema_version: 2 })])
    expect(result.events).toHaveLength(0)
    expect(result.issues[0]?.message).toMatch(/schema_version 2/)
  })

  it('整行不是对象时报 <root>，而不是空路径', () => {
    const result = parseEventLines(['123', '"str"', '[]'])
    expect(result.events).toHaveLength(0)
    expect(result.issues).toHaveLength(3)
    for (const issue of result.issues) {
      expect(issue.message).toMatch(/<root>/)
    }
  })

  it('拒绝非法的时间戳', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', t: -1 }),
      event({ type: 'execution.started', t: 1.5 }),
      event({ type: 'execution.started', t: '1000' }),
    ])
    expect(result.events).toHaveLength(0)
    expect(result.issues).toHaveLength(3)
    expect(result.issues[0]?.message).toMatch(/t：/)
  })

  it('拒绝非法的 seq', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', seq: -1 }),
      event({ type: 'execution.started', seq: 1.5 }),
    ])
    expect(result.events).toHaveLength(0)
    expect(result.issues).toHaveLength(2)
    expect(result.issues[0]?.message).toMatch(/seq：/)
  })

  it('16 种事件类型各自都能通过校验', () => {
    const samples: Record<string, Record<string, unknown>> = {
      'execution.created': { harness: 'claude-code' },
      'execution.started': {},
      'task.input': { prompt: 'p' },
      'tool.call.requested': { tool_use_id: 't', tool: 'Read', input: {} },
      'tool.call.completed': { tool_use_id: 't', tool: 'Read', input: {}, output: 'ok' },
      'tool.call.failed': { tool_use_id: 't', tool: 'Read', input: {}, error: 'boom' },
      'tool.call.denied': { tool_use_id: 't', tool: 'Read', input: {}, reason: 'no' },
      'claim.submitted': { claim_id: 'c', content: 'x' },
      'evidence.added': { evidence: { id: 'ev', type: 't', digest: 'd' } },
      'decision.point': { frame: 'action', before_seq: 3 },
      'checkpoint.created': { trigger: 'compact' },
      'subagent.completed': { agent_type: 'Explore' },
      'execution.completed': {},
      'execution.failed': { error: 'e' },
      'execution.cancelled': {},
      'adapter.error': { message: 'm' },
    }
    expect(Object.keys(samples).sort()).toEqual([...EVENT_TYPES].sort())
    for (const type of EVENT_TYPES) {
      const parsed = EventSchema.safeParse({
        schema_version: 1,
        event_id: 'e',
        execution_id: 'x',
        seq: 1,
        t: 1,
        type,
        ...samples[type],
      })
      expect(parsed.success, `${type} 应该通过校验`).toBe(true)
    }
  })
})

describe('buildTimeline', () => {
  it('按 t 排序，而不是按文件行序', () => {
    const result = parseEventLines([
      event({ type: 'execution.completed', seq: 2, t: 3000 }),
      event({ type: 'execution.started', seq: 1, t: 1000 }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.events.map((e) => e.seq)).toEqual([1, 2])
    expect(timeline.durationMs).toBe(2000)
  })

  it('按 tool_use_id 去重并记录重复', () => {
    const result = parseEventLines([
      event({ type: 'tool.call.requested', seq: 3, t: 1000, tool_use_id: 'toolu_a', tool: 'Read', input: {} }),
      event({ type: 'tool.call.requested', seq: 4, t: 2000, tool_use_id: 'toolu_a', tool: 'Read', input: {} }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.events).toHaveLength(1)
    expect(timeline.duplicates).toEqual([{ key: 'tool:toolu_a:tool.call.requested', seqs: [3, 4] }])
  })

  it('同一 tool_use_id 的不同事件类型不算重复', () => {
    const result = parseEventLines([
      event({ type: 'tool.call.requested', seq: 1, t: 1000, tool_use_id: 'toolu_a', tool: 'Read', input: {} }),
      event({
        type: 'tool.call.completed',
        seq: 2,
        t: 2000,
        tool_use_id: 'toolu_a',
        tool: 'Read',
        input: {},
        output: 'ok',
      }),
    ])
    expect(buildTimeline(result).events).toHaveLength(2)
  })

  it('报出序号缺口', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', seq: 1 }),
      event({ type: 'execution.completed', seq: 5, t: 2000 }),
    ])
    expect(buildTimeline(result).gaps).toEqual([{ fromSeq: 2, toSeq: 4 }])
  })

  it('被去重掉的重复上报不算缺口', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', seq: 1 }),
      event({ type: 'tool.call.requested', seq: 2, t: 2000, tool_use_id: 'toolu_a', tool: 'Read', input: {} }),
      event({ type: 'tool.call.requested', seq: 3, t: 3000, tool_use_id: 'toolu_a', tool: 'Read', input: {} }),
      event({ type: 'execution.completed', seq: 4, t: 4000 }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.duplicates).toHaveLength(1)
    expect(timeline.gaps).toEqual([])
  })

  it('报出序号冲突（不同事件占用同一 seq）', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', seq: 7 }),
      event({ type: 'execution.cancelled', seq: 7, t: 2000 }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.seqConflicts).toHaveLength(1)
    expect(timeline.seqConflicts[0]?.seq).toBe(7)
  })

  it('混入多个 execution_id 时报错', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', execution_id: 'a' }),
      event({ type: 'execution.started', execution_id: 'b', seq: 2, t: 2000 }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.executionIds).toEqual(['a', 'b'])
    expect(timeline.issues.some((i) => i.message.includes('execution_id'))).toBe(true)
  })

  it('统计各类型事件数', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', seq: 1 }),
      event({ type: 'execution.started', seq: 2, t: 2000 }),
      event({ type: 'execution.completed', seq: 3, t: 3000 }),
    ])
    expect(buildTimeline(result).counts).toEqual({ 'execution.started': 2, 'execution.completed': 1 })
  })

  it('相同 t 时按 seq 兜底排序', () => {
    const result = parseEventLines([
      event({ type: 'execution.completed', seq: 2, t: 1000 }),
      event({ type: 'execution.started', seq: 1, t: 1000 }),
    ])
    expect(buildTimeline(result).events.map((e) => e.seq)).toEqual([1, 2])
  })

  it('报出尾部缺口', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', seq: 1 }),
      event({ type: 'tool.call.requested', seq: 2, t: 2000, tool_use_id: 't1', tool: 'Read', input: {} }),
      event({ type: 'execution.completed', seq: 6, t: 3000 }),
    ])
    expect(buildTimeline(result).gaps).toEqual([{ fromSeq: 3, toSeq: 5 }])
  })

  it('空输入不抛异常，各字段为空值', () => {
    const timeline = buildTimeline(parseEventLines([]))
    expect(timeline).toEqual({
      executionIds: [],
      events: [],
      gaps: [],
      duplicates: [],
      contentConflicts: [],
      seqConflicts: [],
      issues: [],
      firstT: null,
      lastT: null,
      durationMs: null,
      counts: {},
    })
  })

  it('同一 key 报三次，记录全部 seq', () => {
    const result = parseEventLines(
      [1, 2, 3].map((i) =>
        event({ type: 'tool.call.requested', seq: i, t: i * 1000, tool_use_id: 't1', tool: 'Read', input: {} }),
      ),
    )
    const timeline = buildTimeline(result)
    expect(timeline.events).toHaveLength(1)
    expect(timeline.duplicates).toEqual([{ key: 'tool:t1:tool.call.requested', seqs: [1, 2, 3] }])
  })

  it('多执行混流时只在主执行上算缺口', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', execution_id: 'a', seq: 1, t: 1000 }),
      event({ type: 'execution.started', execution_id: 'b', seq: 50, t: 2000 }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.gaps).toEqual([])
    expect(timeline.executionIds).toEqual(['a', 'b'])
  })

  it('跨执行的相同 seq 不算序号冲突', () => {
    const result = parseEventLines([
      event({ type: 'execution.started', execution_id: 'a', seq: 1, t: 1000 }),
      event({ type: 'execution.started', execution_id: 'b', seq: 1, t: 2000 }),
    ])
    expect(buildTimeline(result).seqConflicts).toEqual([])
  })
})

describe('内容矛盾（同键但内容不同）', () => {
  it('同一 tool_use_id 但 output 不同 —— 两条都保留并报矛盾', () => {
    const result = parseEventLines([
      event({
        type: 'tool.call.completed',
        seq: 1,
        t: 1000,
        tool_use_id: 't1',
        tool: 'Bash',
        input: {},
        output: '第一次结果',
      }),
      event({
        type: 'tool.call.completed',
        seq: 2,
        t: 2000,
        tool_use_id: 't1',
        tool: 'Bash',
        input: {},
        output: '完全不同的第二次结果',
      }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.events).toHaveLength(2)
    expect(timeline.duplicates).toEqual([])
    expect(timeline.contentConflicts).toEqual([
      { key: 'tool:t1:tool.call.completed', seqs: [1, 2], fields: ['output'] },
    ])
  })

  it('同一 claim_id 但结论互相矛盾 —— 不能静默丢掉', () => {
    const result = parseEventLines([
      event({ type: 'claim.submitted', seq: 1, t: 1000, claim_id: 'c1', content: '金额一致', supports: ['e1'] }),
      event({ type: 'claim.submitted', seq: 2, t: 2000, claim_id: 'c1', content: '金额不一致', supports: [] }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.events.map((e) => (e.type === 'claim.submitted' ? e.content : ''))).toEqual([
      '金额一致',
      '金额不一致',
    ])
    expect(timeline.contentConflicts[0]?.fields).toEqual(['content', 'supports'])
  })

  it('同一 evidence.id 但 digest 不同 —— 证据被改过，必须暴露', () => {
    const result = parseEventLines([
      event({
        type: 'evidence.added',
        seq: 1,
        t: 1000,
        evidence: { id: 'ev1', type: 'order_status', digest: 'sha256:aaa' },
      }),
      event({
        type: 'evidence.added',
        seq: 2,
        t: 2000,
        evidence: { id: 'ev1', type: 'order_status', digest: 'sha256:bbb' },
      }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.events).toHaveLength(2)
    expect(timeline.contentConflicts).toEqual([
      { key: 'evidence:ev1', seqs: [1, 2], fields: ['evidence'] },
    ])
  })

  it('同 frame 同切点但 family 不同 —— 两个决策点都要留', () => {
    const result = parseEventLines([
      event({
        type: 'decision.point',
        seq: 1,
        t: 1000,
        frame: 'failure',
        before_seq: 10,
        family: 'retry-without-inspection',
      }),
      event({
        type: 'decision.point',
        seq: 2,
        t: 2000,
        frame: 'failure',
        before_seq: 10,
        family: 'ignored-error-message',
      }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.events).toHaveLength(2)
    expect(timeline.contentConflicts[0]?.fields).toEqual(['family'])
  })

  it('内容相同的重报仍按重复处理，不算矛盾', () => {
    const result = parseEventLines([
      event({
        type: 'tool.call.completed',
        seq: 1,
        t: 1000,
        tool_use_id: 't1',
        tool: 'Bash',
        input: { command: 'npm test' },
        output: 'ok',
      }),
      event({
        type: 'tool.call.completed',
        seq: 2,
        t: 2000,
        tool_use_id: 't1',
        tool: 'Bash',
        input: { command: 'npm test' },
        output: 'ok',
      }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.events).toHaveLength(1)
    expect(timeline.contentConflicts).toEqual([])
    expect(timeline.duplicates).toHaveLength(1)
  })

  it('三个不同变体全部保留，差异字段取并集', () => {
    const result = parseEventLines([
      event({ type: 'tool.call.completed', seq: 1, t: 1000, tool_use_id: 't1', tool: 'Bash', input: {}, output: 'a' }),
      event({ type: 'tool.call.completed', seq: 2, t: 2000, tool_use_id: 't1', tool: 'Read', input: {}, output: 'a' }),
      event({ type: 'tool.call.completed', seq: 3, t: 3000, tool_use_id: 't1', tool: 'Bash', input: {}, output: 'b' }),
    ])
    const timeline = buildTimeline(result)
    expect(timeline.events).toHaveLength(3)
    expect(timeline.contentConflicts[0]?.seqs).toEqual([1, 2, 3])
    expect(timeline.contentConflicts[0]?.fields).toEqual(['output', 'tool'])
  })
})

describe('contentFingerprint', () => {
  it('忽略 event_id / seq / t', () => {
    const a = EventSchema.parse({
      schema_version: 1,
      event_id: 'evt_a',
      execution_id: 'x',
      seq: 1,
      t: 1000,
      type: 'tool.call.completed',
      tool_use_id: 't1',
      tool: 'Bash',
      input: {},
      output: 'ok',
    })
    const b = EventSchema.parse({
      schema_version: 1,
      event_id: 'evt_b',
      execution_id: 'x',
      seq: 9,
      t: 9000,
      type: 'tool.call.completed',
      tool_use_id: 't1',
      tool: 'Bash',
      input: {},
      output: 'ok',
    })
    expect(contentFingerprint(a)).toBe(contentFingerprint(b))
  })

  it('内容不同则指纹不同', () => {
    const a = EventSchema.parse({
      schema_version: 1,
      event_id: 'evt_a',
      execution_id: 'x',
      seq: 1,
      t: 1000,
      type: 'tool.call.completed',
      tool_use_id: 't1',
      tool: 'Bash',
      input: {},
      output: 'ok',
    })
    const b = EventSchema.parse({
      schema_version: 1,
      event_id: 'evt_a',
      execution_id: 'x',
      seq: 1,
      t: 1000,
      type: 'tool.call.completed',
      tool_use_id: 't1',
      tool: 'Bash',
      input: {},
      output: 'different',
    })
    expect(contentFingerprint(a)).not.toBe(contentFingerprint(b))
  })

  it('字段顺序不影响指纹', () => {
    const a = EventSchema.parse({
      schema_version: 1,
      event_id: 'evt_a',
      execution_id: 'x',
      seq: 1,
      t: 1000,
      type: 'tool.call.completed',
      tool_use_id: 't1',
      tool: 'Bash',
      input: { a: 1, b: 2 },
      output: 'ok',
    })
    const b = EventSchema.parse({
      schema_version: 1,
      event_id: 'evt_a',
      execution_id: 'x',
      seq: 1,
      t: 1000,
      type: 'tool.call.completed',
      tool_use_id: 't1',
      tool: 'Bash',
      input: { b: 2, a: 1 },
      output: 'ok',
    })
    expect(contentFingerprint(a)).toBe(contentFingerprint(b))
  })
})

describe('idempotencyKey', () => {
  const cases: Array<[Event, string]> = [
    [
      {
        schema_version: 1,
        event_id: 'evt_a',
        execution_id: 'e',
        seq: 1,
        t: 0,
        type: 'tool.call.requested',
        tool_use_id: 'toolu_a',
        tool: 'Read',
        input: {},
      },
      'tool:toolu_a:tool.call.requested',
    ],
    [
      {
        schema_version: 1,
        event_id: 'evt_b',
        execution_id: 'e',
        seq: 2,
        t: 0,
        type: 'claim.submitted',
        claim_id: 'c1',
        content: 'x',
        supports: [],
      },
      'claim:c1',
    ],
    [
      {
        schema_version: 1,
        event_id: 'evt_c',
        execution_id: 'e',
        seq: 3,
        t: 0,
        type: 'decision.point',
        frame: 'failure',
        before_seq: 9,
      },
      'decision:failure:9',
    ],
    [
      { schema_version: 1, event_id: 'evt_d', execution_id: 'e', seq: 4, t: 0, type: 'execution.started' },
      'event:evt_d',
    ],
    [
      {
        schema_version: 1,
        event_id: 'evt_e',
        execution_id: 'e',
        seq: 5,
        t: 0,
        type: 'evidence.added',
        evidence: { id: 'ev1', type: 'order_status', digest: 'sha256:a' },
      },
      'evidence:ev1',
    ],
    [
      {
        schema_version: 1,
        event_id: 'evt_f',
        execution_id: 'e',
        seq: 6,
        t: 0,
        type: 'tool.call.failed',
        tool_use_id: 'toolu_b',
        tool: 'Bash',
        input: {},
        error: 'boom',
      },
      'tool:toolu_b:tool.call.failed',
    ],
    [
      {
        schema_version: 1,
        event_id: 'evt_g',
        execution_id: 'e',
        seq: 7,
        t: 0,
        type: 'tool.call.denied',
        tool_use_id: 'toolu_c',
        tool: 'Write',
        input: {},
        reason: 'forbidden',
      },
      'tool:toolu_c:tool.call.denied',
    ],
  ]

  it.each(cases)('%#', (e, expected) => {
    expect(idempotencyKey(e)).toBe(expected)
  })
})
