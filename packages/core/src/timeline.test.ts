import { describe, expect, it } from 'vitest'
import { buildTimeline, idempotencyKey, parseEventLines, type Event } from './index.js'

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
  ]

  it.each(cases)('%#', (e, expected) => {
    expect(idempotencyKey(e)).toBe(expected)
  })
})
