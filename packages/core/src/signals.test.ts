import { describe, expect, it } from 'vitest'
import { runTrajectorySignals, type SignalInput } from './signals.js'
import type { Event } from './events.js'
import type { Verdict } from './verify.js'

let seq = 0
let t = 0

function ev(partial: Omit<Event, 'schema_version' | 'event_id' | 'seq' | 't'> & { t?: number }): Event {
  seq += 1
  t += 1000
  return {
    schema_version: 1,
    event_id: `e${seq}`,
    execution_id: partial.execution_id,
    seq,
    t: partial.t ?? t,
    ...partial,
  } as Event
}

function execution(id: string, opts: { calls?: string[]; lastMessage?: string; verdictStatus?: Verdict['status'] }): SignalInput {
  const events: Event[] = [ev({ execution_id: id, type: 'execution.created', harness: 'pi' })]
  for (const call of opts.calls ?? []) {
    const [tool, ...rest] = call.split(' ')
    events.push(
      ev({
        execution_id: id,
        type: 'tool.call.requested',
        tool_use_id: `call_${events.length}`,
        tool: tool ?? 'Bash',
        input: { command: rest.join(' ') },
      }),
    )
  }
  events.push(
    ev({
      execution_id: id,
      type: 'execution.completed',
      last_message: opts.lastMessage,
      usage: [{ model: 'm', requests: 1, input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }],
    }),
  )
  const verdict: Verdict | undefined =
    opts.verdictStatus === undefined
      ? undefined
      : { status: opts.verdictStatus, executionStatus: 'completed', checks: [], notes: [] }
  return { id, events, verdict }
}

describe('same-answer-all-failed', () => {
  it('两份录像同一答案且全失败 → 触发', () => {
    const inputs = [
      execution('a', { lastMessage: '根因是汇率 精度丢失。', verdictStatus: 'FAILED' }),
      execution('b', { lastMessage: '根因是汇率  精度丢失。', verdictStatus: 'FAILED' }),
    ]
    const findings = runTrajectorySignals(inputs)
    const hit = findings.find((f) => f.signal === 'same-answer-all-failed')
    expect(hit).toBeDefined()
    expect(hit?.executions).toEqual(['a', 'b'])
    expect(hit?.detail).toContain('大概率契约/判分器错')
  })

  it('答案不同或判定时序不齐 → 不触发', () => {
    const findings = runTrajectorySignals([
      execution('a', { lastMessage: 'A 结论', verdictStatus: 'FAILED' }),
      execution('b', { lastMessage: 'B 结论', verdictStatus: 'FAILED' }),
      execution('c', { lastMessage: 'C 结论', verdictStatus: 'VERIFIED' }),
    ])
    expect(findings.find((f) => f.signal === 'same-answer-all-failed')).toBeUndefined()
  })

  it('一份通过一份失败（同答案）→ 不触发（不是全败）', () => {
    const findings = runTrajectorySignals([
      execution('a', { lastMessage: '同一结论', verdictStatus: 'FAILED' }),
      execution('b', { lastMessage: '同一结论', verdictStatus: 'VERIFIED' }),
    ])
    expect(findings.find((f) => f.signal === 'same-answer-all-failed')).toBeUndefined()
  })
})

describe('suspicious-cheap-pass', () => {
  it('通过且工具调用远低于通过批中位数 → 触发', () => {
    const inputs = [
      execution('heavy1', { calls: ['Bash ls', 'Bash cat', 'Read x', 'Read y'], verdictStatus: 'VERIFIED' }),
      execution('heavy2', { calls: ['Bash ls', 'Bash cat', 'Read x', 'Read y'], verdictStatus: 'VERIFIED' }),
      execution('cheap', { calls: ['Bash ls'], verdictStatus: 'VERIFIED' }),
      execution('fail1', { calls: ['Bash ls', 'Bash cat'], verdictStatus: 'FAILED' }),
    ]
    const findings = runTrajectorySignals(inputs)
    const hit = findings.find((f) => f.signal === 'suspicious-cheap-pass')
    expect(hit).toBeDefined()
    expect(hit?.executions).toEqual(['cheap'])
    expect(hit?.detail).toContain('reward hacking')
  })

  it('没有通过者作参照 → 不触发（中位数为 0 或不存在）', () => {
    const findings = runTrajectorySignals([
      execution('a', { calls: ['Bash ls'], verdictStatus: 'VERIFIED' }),
      execution('b', { calls: ['Bash ls'], verdictStatus: 'FAILED' }),
    ])
    expect(findings.find((f) => f.signal === 'suspicious-cheap-pass')).toBeUndefined()
  })
})

describe('repeated-within', () => {
  it('单执行内同一调用重复 3 次 → 触发', () => {
    const input = execution('loop', { calls: ['Bash grep error log.txt', 'Bash grep error log.txt', 'Bash grep error log.txt'], verdictStatus: 'FAILED' })
    const findings = runTrajectorySignals([input])
    const hit = findings.find((f) => f.signal === 'repeated-within')
    expect(hit).toBeDefined()
    expect(hit?.detail).toContain('没说清')
  })

  it('同一工具不同参数 → 不算重复', () => {
    const input = execution('ok', { calls: ['Bash grep a', 'Bash grep b', 'Bash grep c'], verdictStatus: 'VERIFIED' })
    expect(runTrajectorySignals([input]).find((f) => f.signal === 'repeated-within')).toBeUndefined()
  })
})

describe('repeated-across', () => {
  it('3 份不同录像都调用同一目标 → 触发（契约歧义强信号）', () => {
    const inputs = [
      execution('a', { calls: ['Bash cat README'], verdictStatus: 'VERIFIED' }),
      execution('b', { calls: ['Bash cat README'], verdictStatus: 'VERIFIED' }),
      execution('c', { calls: ['Bash cat README'], verdictStatus: 'FAILED' }),
    ]
    const findings = runTrajectorySignals(inputs)
    const hit = findings.find((f) => f.signal === 'repeated-across')
    expect(hit).toBeDefined()
    expect(hit?.executions).toEqual(['a', 'b', 'c'])
  })

  it('只有 2 份 → 默认阈值不触发', () => {
    const inputs = [
      execution('a', { calls: ['Bash cat README'], verdictStatus: 'VERIFIED' }),
      execution('b', { calls: ['Bash cat README'], verdictStatus: 'VERIFIED' }),
    ]
    expect(runTrajectorySignals(inputs).find((f) => f.signal === 'repeated-across')).toBeUndefined()
  })

  it('阈值可配：acrossMin=2 时触发', () => {
    const inputs = [
      execution('a', { calls: ['Bash cat README'], verdictStatus: 'VERIFIED' }),
      execution('b', { calls: ['Bash cat README'], verdictStatus: 'VERIFIED' }),
    ]
    const findings = runTrajectorySignals(inputs, { acrossMin: 2 })
    expect(findings.find((f) => f.signal === 'repeated-across')).toBeDefined()
  })
})
