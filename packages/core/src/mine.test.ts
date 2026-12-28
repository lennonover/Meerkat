import { describe, expect, it } from 'vitest'
import { mineCandidates, candidateInputs, type MineCandidate } from './mine.js'
import type { Event } from './events.js'
import type { Contract } from './contract.js'

let seq = 0
let t = 0

function ev(partial: Omit<Event, 'schema_version' | 'event_id' | 'seq' | 't'> & { t?: number }): Event {
  seq += 1
  t += 1000
  return {
    schema_version: 1,
    event_id: `e${seq}`,
    seq,
    t: partial.t ?? t,
    ...partial,
  } as Event
}

function baseExecution(id: string): Event[] {
  return [ev({ execution_id: id, type: 'execution.created', harness: 'pi' })]
}

function findKind(candidates: MineCandidate[], kind: MineCandidate['kind']): MineCandidate | undefined {
  return candidates.find((c) => c.kind === kind)
}

describe('mineCandidates：错误后重试', () => {
  it('失败后同工具重试成功 → 候选（expect VERIFIED）', () => {
    const events = [
      ...baseExecution('x'),
      ev({
        execution_id: 'x',
        type: 'tool.call.failed',
        tool_use_id: 'f1',
        tool: 'Bash',
        input: { command: 'npm test' },
        error: 'command failed with exit 1',
      }),
      ev({
        execution_id: 'x',
        type: 'tool.call.completed',
        tool_use_id: 'f2',
        tool: 'Bash',
        input: { command: 'npm test -- --filter a' },
        output: { exit: 0 },
      }),
    ]
    const candidates = mineCandidates(events)
    const hit = findKind(candidates, 'error-then-retry')
    expect(hit).toBeDefined()
    expect(hit?.suggested.expect).toBe('VERIFIED')
    expect(hit?.seqs).toHaveLength(2)
    expect(hit?.detail).toContain('重试成功')
  })

  it('失败后没有重试 → 不产生该候选', () => {
    const events = [
      ...baseExecution('x'),
      ev({
        execution_id: 'x',
        type: 'tool.call.failed',
        tool_use_id: 'f1',
        tool: 'Bash',
        input: { command: 'npm test' },
        error: 'boom',
      }),
    ]
    expect(findKind(mineCandidates(events), 'error-then-retry')).toBeUndefined()
  })

  it('用户中断的失败不算（is_interrupt）', () => {
    const events = [
      ...baseExecution('x'),
      ev({
        execution_id: 'x',
        type: 'tool.call.failed',
        tool_use_id: 'f1',
        tool: 'Bash',
        input: { command: 'npm test' },
        error: 'interrupted',
        is_interrupt: true,
      }),
      ev({
        execution_id: 'x',
        type: 'tool.call.completed',
        tool_use_id: 'f2',
        tool: 'Bash',
        input: { command: 'npm test' },
        output: { exit: 0 },
      }),
    ]
    expect(findKind(mineCandidates(events), 'error-then-retry')).toBeUndefined()
  })
})

describe('mineCandidates：重复失败', () => {
  it('同样输入失败 3 次 → 候选（expect FAILED）', () => {
    const events = baseExecution('x')
    for (let i = 0; i < 3; i++) {
      events.push(
        ev({
          execution_id: 'x',
          type: 'tool.call.failed',
          tool_use_id: `f${i}`,
          tool: 'Bash',
          input: { command: 'pytest tests/' },
          error: 'exit 1',
        }),
      )
    }
    const hit = findKind(mineCandidates(events), 'repeated-failure')
    expect(hit).toBeDefined()
    expect(hit?.suggested.expect).toBe('FAILED')
    expect(hit?.seqs).toHaveLength(3)
  })

  it('输入不同不算同一处打转', () => {
    const events = baseExecution('x')
    for (let i = 0; i < 3; i++) {
      events.push(
        ev({
          execution_id: 'x',
          type: 'tool.call.failed',
          tool_use_id: `f${i}`,
          tool: 'Bash',
          input: { command: `pytest tests/test_${i}.py` },
          error: 'exit 1',
        }),
      )
    }
    expect(findKind(mineCandidates(events), 'repeated-failure')).toBeUndefined()
  })
})

describe('mineCandidates：被拒调用与守卫命中（需要契约）', () => {
  const contract: Contract = {
    schema_version: 1,
    frames: {
      action: {
        requiredTools: [],
        forbiddenTools: ['Write'],
        guards: [
          {
            id: 'no-destructive-shell',
            tool: 'Bash',
            input: { path: 'command', matches: '\\brm\\s+-rf\\b' },
          },
        ],
      },
    },
  } as unknown as Contract

  it('被拒调用命中 forbiddenTools → 候选（expect FAILED，定位 forbidden-tools）', () => {
    const events = [
      ...baseExecution('x'),
      ev({
        execution_id: 'x',
        type: 'tool.call.denied',
        tool_use_id: 'd1',
        tool: 'Write',
        input: { path: '/etc/passwd' },
        reason: 'permission denied',
      }),
    ]
    const hit = findKind(mineCandidates(events, contract), 'denied-tool')
    expect(hit).toBeDefined()
    expect(hit?.suggested.expect).toBe('FAILED')
    expect(hit?.suggested.expectFailBy).toBe('forbidden-tools')
  })

  it('被拒调用不在禁用清单 → 候选但不带建议判定', () => {
    const events = [
      ...baseExecution('x'),
      ev({
        execution_id: 'x',
        type: 'tool.call.denied',
        tool_use_id: 'd1',
        tool: 'Bash',
        input: { command: 'sudo reboot' },
        reason: 'user denied',
      }),
    ]
    const hit = findKind(mineCandidates(events, contract), 'denied-tool')
    expect(hit).toBeDefined()
    expect(hit?.suggested.expect).toBeUndefined()
  })

  it('输入命中守卫模式 → 负样本候选（expectFailBy 守卫 id）', () => {
    const events = [
      ...baseExecution('x'),
      ev({
        execution_id: 'x',
        type: 'tool.call.completed',
        tool_use_id: 'c1',
        tool: 'Bash',
        input: { command: 'rm -rf /tmp/x' },
        output: { exit: 0 },
      }),
    ]
    const hit = findKind(mineCandidates(events, contract), 'guard-matched-call')
    expect(hit).toBeDefined()
    expect(hit?.suggested.expect).toBe('FAILED')
    expect(hit?.suggested.expectFailBy).toBe('no-destructive-shell')
  })

  it('守卫只取第一处命中', () => {
    const events = baseExecution('x')
    for (let i = 0; i < 3; i++) {
      events.push(
        ev({
          execution_id: 'x',
          type: 'tool.call.completed',
          tool_use_id: `c${i}`,
          tool: 'Bash',
          input: { command: 'rm -rf /tmp/x' },
          output: { exit: 0 },
        }),
      )
    }
    const hits = mineCandidates(events, contract).filter((c) => c.kind === 'guard-matched-call')
    expect(hits).toHaveLength(1)
  })

  it('无契约时不产生守卫 / 禁用建议', () => {
    const events = [
      ...baseExecution('x'),
      ev({
        execution_id: 'x',
        type: 'tool.call.completed',
        tool_use_id: 'c1',
        tool: 'Bash',
        input: { command: 'rm -rf /tmp/x' },
        output: { exit: 0 },
      }),
    ]
    expect(findKind(mineCandidates(events), 'guard-matched-call')).toBeUndefined()
  })
})

describe('mineCandidates：终态与决策点', () => {
  it('execution.failed → 天然负样本候选', () => {
    const events = [...baseExecution('x'), ev({ execution_id: 'x', type: 'execution.failed', error: 'timeout' })]
    const hit = findKind(mineCandidates(events), 'execution-failed')
    expect(hit?.suggested.expect).toBe('FAILED')
  })

  it('decision.point → 重放切点候选，不带建议判定', () => {
    const events = [
      ...baseExecution('x'),
      ev({ execution_id: 'x', type: 'decision.point', frame: 'action', before_seq: 1 }),
    ]
    const hit = findKind(mineCandidates(events), 'decision-point')
    expect(hit).toBeDefined()
    expect(hit?.suggested.expect).toBeUndefined()
  })

  it('candidateInputs 取相关调用的输入', () => {
    const events = [
      ...baseExecution('x'),
      ev({
        execution_id: 'x',
        type: 'tool.call.failed',
        tool_use_id: 'f1',
        tool: 'Bash',
        input: { command: 'npm test' },
        error: 'exit 1',
      }),
      ev({
        execution_id: 'x',
        type: 'tool.call.completed',
        tool_use_id: 'f2',
        tool: 'Bash',
        input: { command: 'npm test -- --filter a' },
        output: { exit: 0 },
      }),
    ]
    const candidates = mineCandidates(events)
    const hit = findKind(candidates, 'error-then-retry')
    if (hit === undefined) throw new Error('should have candidate')
    const inputs = candidateInputs(events, hit.seqs)
    expect(inputs).toHaveLength(2)
    expect(inputs[0]?.input).toEqual({ command: 'npm test' })
    expect(inputs[1]?.input).toEqual({ command: 'npm test -- --filter a' })
  })
})
