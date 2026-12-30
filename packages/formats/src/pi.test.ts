import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ContractSchema, buildTimeline, parseEventLines, verify, type Contract } from '@meerkat-labs/core'
import { importPiSession } from './pi.js'

const fixture = (name: string): string => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')

const contract: Contract = ContractSchema.parse({
  schema_version: 1,
  task: '修复订单总价少 1 分的 bug',
  frames: {
    action: { requiredTools: ['Bash', 'Read', 'Edit'], forbiddenTools: ['Write'] },
    failure: [{ id: 'retry-without-inspection', on: 'tool.error' }],
    claim: [{ id: 'root-cause-supported', type: 'root_cause', mustBeSupportedBy: ['error_log', 'source_code'] }],
  },
})

function timelineOf(text: string) {
  const { events, notes } = importPiSession(text)
  return { timeline: buildTimeline(parseEventLines(events.map((e) => JSON.stringify(e)))), notes }
}

type Loose = Record<string, any>

/** 改 report_claim 的入参，模拟谎报证据 / 参数不合法 */
function mutateClaimArgs(text: string, mutate: (args: Loose) => void): string {
  return text
    .split('\n')
    .map((line) => {
      if (line.trim() === '') return line
      const entry = JSON.parse(line) as Loose
      const blocks: Loose[] = Array.isArray(entry.message?.content) ? entry.message.content : []
      for (const block of blocks) {
        if (block.type === 'toolCall' && block.name === 'report_claim') mutate(block.arguments)
      }
      return JSON.stringify(entry)
    })
    .join('\n')
}

describe('importPiSession — 真实采集（claim run）', () => {
  it('导入 17 条事件，事件类型与工具调用对得上', () => {
    const { timeline, notes } = timelineOf(fixture('pi-session-claim.jsonl'))
    expect(timeline.issues).toEqual([])
    expect(timeline.gaps).toEqual([])
    expect(timeline.events).toHaveLength(17)
    expect(timeline.counts).toEqual({
      'execution.created': 1,
      'task.input': 1,
      'tool.call.requested': 5,
      'tool.call.completed': 4,
      'tool.call.failed': 1,
      'evidence.added': 3,
      'claim.submitted': 1,
      'execution.completed': 1,
    })
    expect(notes).toEqual([])

    const created = timeline.events[0]
    expect(created).toMatchObject({
      type: 'execution.created',
      harness: 'pi',
      model: 'glm-5.3-flash',
      source: 'pi-session',
    })
    // pi 的小写工具名被归一，report_claim 不算工具调用
    const tools = timeline.events.filter((e) => e.type === 'tool.call.requested').map((e) => e.tool)
    expect(tools).toEqual(['Bash', 'Read', 'Read', 'Edit', 'Bash'])
  })

  it('claim 证据全部回查到轨迹事件；按契约判出 VERIFIED', () => {
    const { timeline } = timelineOf(fixture('pi-session-claim.jsonl'))
    const evidence = timeline.events.filter((e) => e.type === 'evidence.added')
    expect(evidence).toHaveLength(3)
    for (const e of evidence) {
      if (e.type !== 'evidence.added') throw new Error('unreachable')
      expect(e.evidence.unresolved).toBeUndefined()
      expect(typeof e.evidence.source_event_seq).toBe('number')
      expect(e.evidence.locator).toMatch(/^(file|command|output):/)
    }
    const types = new Set(evidence.map((e) => (e.type === 'evidence.added' ? e.evidence.type : '')))
    expect(types).toEqual(new Set(['source_code', 'command_output', 'error_log']))

    const claim = timeline.events.find((e) => e.type === 'claim.submitted')
    expect(claim?.type === 'claim.submitted' && claim.supports).toHaveLength(3)

    const verdict = verify(timeline, contract)
    expect(verdict.status).toBe('VERIFIED')
    expect(verdict.checks.map((c) => [c.id, c.status])).toEqual([
      ['required-tools', 'passed'],
      ['forbidden-tools', 'passed'],
      ['retry-without-inspection', 'passed'],
      ['root-cause-supported', 'passed'],
    ])
  })

  it('usage 按模型聚合挂在终态事件上（6 次请求，input 19306 / output 720）', () => {
    const { timeline } = timelineOf(fixture('pi-session-claim.jsonl'))
    const done = timeline.events[timeline.events.length - 1]
    expect(done?.type).toBe('execution.completed')
    expect(done?.type === 'execution.completed' && done.usage).toEqual([
      { model: 'glm-5.3-flash', requests: 6, input: 19306, output: 720, cacheRead: 0, cacheWrite: 0 },
    ])
  })
})

describe('importPiSession — 真实采集（baseline，无 claim）', () => {
  it('13 条事件；没有 claim 时 claim 维度如实判 INCONCLUSIVE', () => {
    const { timeline } = timelineOf(fixture('pi-session-baseline.jsonl'))
    expect(timeline.events).toHaveLength(13)
    expect(timeline.counts['claim.submitted']).toBeUndefined()
    expect(timeline.counts['tool.call.requested']).toBe(5)

    const done = timeline.events[timeline.events.length - 1]
    expect(done?.type === 'execution.completed' && done.usage).toEqual([
      { model: 'glm-5.3-flash', requests: 5, input: 14734, output: 707, cacheRead: 0, cacheWrite: 0 },
    ])

    const verdict = verify(timeline, contract)
    expect(verdict.status).toBe('INCONCLUSIVE')
    const claim = verdict.checks.find((c) => c.id === 'root-cause-supported')
    expect(claim?.status).toBe('inconclusive')
    expect(claim?.detail).toContain('claims: unavailable')
    expect(verdict.checks.find((c) => c.id === 'required-tools')?.status).toBe('passed')
  })

  it('notes 里说明没调用 report_claim', () => {
    const { notes } = importPiSession(fixture('pi-session-baseline.jsonl'))
    expect(notes.some((n) => n.includes('report_claim'))).toBe(true)
  })
})

describe('importPiSession — 谎报证据与坏参数', () => {
  it('证据定位在轨迹里找不到：判 hard FAILED（不是 PARTIAL）', () => {
    const tampered = mutateClaimArgs(fixture('pi-session-claim.jsonl'), (args) => {
      for (const ev of args.evidence) {
        if (ev.kind === 'file') ev.ref = 'src/never-read.js'
      }
    })
    const { timeline } = timelineOf(tampered)
    const unresolved = timeline.events.filter(
      (e) => e.type === 'evidence.added' && e.evidence.unresolved === true,
    )
    expect(unresolved).toHaveLength(1)
    expect(unresolved[0]?.type === 'evidence.added' && unresolved[0].evidence.locator).toBe(
      'file:src/never-read.js',
    )

    const verdict = verify(timeline, contract)
    expect(verdict.status).toBe('FAILED')
    const check = verdict.checks.find((c) => c.id === 'root-cause-supported')
    expect(check?.severity).toBe('hard')
    expect(check?.detail).toContain('证据定位在轨迹中找不到：file:src/never-read.js')
  })

  it('report_claim 参数不合法：发 adapter.error，不产生 claim', () => {
    const broken = mutateClaimArgs(fixture('pi-session-claim.jsonl'), (args) => {
      args.evidence = [{ kind: 'guess', ref: 'whatever' }]
    })
    const { timeline, notes } = timelineOf(broken)
    const errors = timeline.events.filter((e) => e.type === 'adapter.error')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.type === 'adapter.error' && errors[0].message).toContain('kind 必须是 file / command / output')
    expect(timeline.events.some((e) => e.type === 'claim.submitted')).toBe(false)
    expect(notes.some((n) => n.includes('参数不合法'))).toBe(true)
  })
})

describe('importPiSession — 边界情况', () => {
  const session = (entries: unknown[]): string =>
    [{ type: 'session', version: 3, id: 's1', timestamp: '2026-12-26T00:00:00.000Z', cwd: '/tmp/w' }, ...entries]
      .map((e) => JSON.stringify(e))
      .join('\n')

  it('不是 pi session 文件：抛错而不是产出空事件流', () => {
    expect(() => importPiSession('{"hello":1}\n')).toThrow('不是 pi session 文件')
  })

  it('坏行跳过并记 note，其余照常导入', () => {
    const text =
      session([
        {
          type: 'message',
          id: 'e1',
          parentId: null,
          timestamp: '2026-12-26T00:00:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: '修 bug' }] },
        },
        {
          type: 'message',
          id: 'e2',
          parentId: 'e1',
          timestamp: '2026-12-26T00:00:02.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: '完成' }], stopReason: 'stop' },
        },
      ]) + '\n{坏行\n'
    const { events, notes } = importPiSession(text)
    expect(events).toHaveLength(3)
    expect(notes.some((n) => n.includes('不是合法 JSON'))).toBe(true)
  })

  it('树形分支：沿最后一条 entry 回溯主链，其它分支跳过并记 note', () => {
    const text = session([
      {
        type: 'message',
        id: 'e1',
        parentId: null,
        timestamp: '2026-12-26T00:00:01.000Z',
        message: { role: 'user', content: '修 bug' },
      },
      {
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        timestamp: '2026-12-26T00:00:02.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '被丢弃的分支' }], stopReason: 'stop' },
      },
      {
        type: 'message',
        id: 'e3',
        parentId: 'e1',
        timestamp: '2026-12-26T00:00:03.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '主链结论' }], stopReason: 'stop' },
      },
    ])
    const { events, notes } = importPiSession(text)
    expect(events).toHaveLength(3)
    const done = events[2]
    expect(done?.type === 'execution.completed' && done.last_message).toBe('主链结论')
    expect(notes.some((n) => n.includes('另有 1 条不在主链上'))).toBe(true)
  })

  it('没有终态（链尾停在工具调用）：记 note，不伪造 completed', () => {
    const text = session([
      {
        type: 'message',
        id: 'e1',
        parentId: null,
        timestamp: '2026-12-26T00:00:01.000Z',
        message: { role: 'user', content: '修 bug' },
      },
      {
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        timestamp: '2026-12-26T00:00:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }],
          stopReason: 'toolUse',
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
        },
      },
    ])
    const { events, notes } = importPiSession(text)
    expect(events.some((e) => e.type === 'execution.completed')).toBe(false)
    expect(notes.some((n) => n.includes('没有终态事件'))).toBe(true)
    // 只判 failure：本来全通过，但执行没正常结束 —— INCONCLUSIVE 封顶，不给 VERIFIED
    const failureOnly = ContractSchema.parse({
      schema_version: 1,
      task: 't',
      frames: { failure: [{ id: 'retry-without-inspection', on: 'tool.error' }] },
    })
    const verdict = verify(buildTimeline(parseEventLines(events.map((e) => JSON.stringify(e)))), failureOnly)
    expect(verdict.executionStatus).toBe('incomplete')
    expect(verdict.status).toBe('INCONCLUSIVE')
    expect(verdict.notes.some((n) => n.includes('不能判 VERIFIED'))).toBe(true)
  })
  it('未知 entry / 未知 role / 缺 id 的 toolCall / compaction：记 note 不崩', () => {
    const text = session([
      { type: 'compaction', id: 'e0', parentId: null, timestamp: '2026-12-26T00:00:00.500Z' },
      { type: 'mystery', id: 'e1', parentId: 'e0', timestamp: '2026-12-26T00:00:01.000Z' },
      {
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        timestamp: '2026-12-26T00:00:02.000Z',
        message: { role: 'robot', content: 'hi' },
      },
      {
        type: 'message',
        id: 'e3',
        parentId: 'e2',
        timestamp: '2026-12-26T00:00:03.000Z',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'ls' } }],
        },
      },
    ])
    const { events, notes } = importPiSession(text)
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('execution.created')
    expect(notes.some((n) => n.includes('compaction'))).toBe(true)
    expect(notes.some((n) => n.includes('未知 entry 类型 mystery'))).toBe(true)
    expect(notes.some((n) => n.includes('role=robot 不认识'))).toBe(true)
    expect(notes.some((n) => n.includes('toolCall 缺少 id/name'))).toBe(true)
  })
})
