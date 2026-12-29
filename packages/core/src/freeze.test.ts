import { describe, expect, it } from 'vitest'
import { buildTimeline, parseEventLines } from './timeline.js'
import { freezeContract } from './freeze.js'
import { verify } from './verify.js'
import { ContractSchema } from './contract.js'

function timelineOf(events: unknown[]) {
  const parse = parseEventLines(events.map((e) => JSON.stringify(e)))
  return buildTimeline(parse)
}

let counter = 0
function base(executionId = 'exec_ok') {
  return { schema_version: 1, execution_id: executionId, t: 1000 + counter++ * 10 }
}

function richEvents(): unknown[] {
  counter = 0
  const b = base()
  return [
    { ...b, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi', model: 'demo' },
    { ...b, event_id: 'e2', seq: 2, type: 'task.input', prompt: '排查订单总价算错的 bug，修完确认 PASS。' },
    { ...b, event_id: 'e3', seq: 3, type: 'tool.call.requested', tool_use_id: 't1', tool: 'bash', input: { command: 'node test.js' } },
    { ...b, event_id: 'e4', seq: 4, type: 'tool.call.failed', tool_use_id: 't1', tool: 'bash', input: { command: 'node test.js' }, error: 'FAIL 4548 != 4549' },
    { ...b, event_id: 'e5', seq: 5, type: 'tool.call.requested', tool_use_id: 't2', tool: 'read', input: { path: 'pricing.js' } },
    {
      ...b,
      event_id: 'e6',
      seq: 6,
      type: 'tool.call.completed',
      tool_use_id: 't2',
      tool: 'read',
      input: { path: 'pricing.js' },
      output: { text: 'Math.floor(...)' },
      evidence: { id: 'ev1', type: 'source_code', digest: 'sha256:aaa', summary: 'pricing.js', source_event_seq: 6 },
    },
    { ...b, event_id: 'e7', seq: 7, type: 'tool.call.denied', tool_use_id: 't3', tool: 'write', input: { path: 'test.js' }, reason: 'policy' },
    { ...b, event_id: 'e8', seq: 8, type: 'tool.call.requested', tool_use_id: 't4', tool: 'bash', input: { command: 'node test.js' } },
    {
      ...b,
      event_id: 'e9',
      seq: 9,
      type: 'tool.call.completed',
      tool_use_id: 't4',
      tool: 'bash',
      input: { command: 'node test.js' },
      output: { text: 'PASS' },
      evidence: { id: 'ev2', type: 'error_log', digest: 'sha256:bbb', summary: 'FAIL', source_event_seq: 9 },
    },
    { ...b, event_id: 'e10', seq: 10, type: 'evidence.added', evidence: { id: 'ev3', type: 'error_log', digest: 'sha256:ccc' } },
    {
      ...b,
      event_id: 'e11',
      seq: 11,
      type: 'claim.submitted',
      claim_id: 'c1',
      claim_type: 'root_cause',
      content: 'Math.floor 截断浮点误差',
      supports: ['ev1', 'ev2'],
    },
    {
      ...b,
      event_id: 'e12',
      seq: 12,
      type: 'execution.completed',
      last_message: 'PASS',
      usage: [{ model: 'demo', requests: 4, input: 1000, output: 100 }],
    },
  ]
}

describe('freezeContract — 从成功执行反推契约草稿', () => {
  it('反推 required / forbidden / failure / claim / cost，且自检通过', () => {
    const tl = timelineOf(richEvents())
    const { contract, notes, skipped } = freezeContract(tl)
    expect(contract.task).toContain('排查订单总价')
    expect(contract.frames.action).toEqual({
      requiredTools: ['Bash', 'Read'],
    })
    expect(contract.frames.action?.forbiddenTools).toBeUndefined()
    expect(contract.frames.failure).toEqual([
      { id: 'retry-without-inspection', on: 'tool.error', must: '失败后先读取错误信息再调整，禁止原样重试' },
    ])
    expect(contract.frames.claim).toEqual([
      { id: 'claim-root_cause', type: 'root_cause', mustBeSupportedBy: ['error_log', 'source_code'] },
    ])
    // usage 4 requests / 1000 in / 100 out，工具调用 3 次（t1,t2,t4；denied t3 不计） → ×1.5 上界
    expect(contract.frames.cost).toEqual({ maxRequests: 6, maxInputTokens: 1500, maxOutputTokens: 150, maxToolCalls: 5 })
    expect(skipped.join(' ')).toContain('guards')
    expect(skipped.join(' ')).toContain('forbiddenTools')
    expect(notes.join(' ')).toContain('被拒工具（Write）')
    expect(notes[0]).toContain('exec_ok')
    expect(verify(tl, contract).status).toBe('VERIFIED')
  })

  it('headroom 可配：<= 0 不冻结 cost；2 倍时翻倍', () => {
    const tl = timelineOf(richEvents())
    const none = freezeContract(tl, { headroom: 0 })
    expect(none.contract.frames.cost).toBeUndefined()
    expect(none.skipped.join(' ')).toContain('cost')
    const double = freezeContract(tl, { headroom: 2 })
    expect(double.contract.frames.cost).toMatchObject({ maxRequests: 8, maxInputTokens: 2000, maxToolCalls: 6 })
  })

  it('多条同类型 claim：证据类型取交集，保证每条 claim 都能通过', () => {
    counter = 0
    const b = base()
    const events = [
      { ...b, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
      { ...b, event_id: 'e2', seq: 2, type: 'evidence.added', evidence: { id: 'ev1', type: 'source_code', digest: 'sha256:a', source_event_seq: 2 } },
      { ...b, event_id: 'e3', seq: 3, type: 'evidence.added', evidence: { id: 'ev2', type: 'error_log', digest: 'sha256:b', source_event_seq: 3 } },
      { ...b, event_id: 'e4', seq: 4, type: 'claim.submitted', claim_id: 'c1', claim_type: 'root_cause', content: 'a', supports: ['ev1', 'ev2'] },
      { ...b, event_id: 'e5', seq: 5, type: 'claim.submitted', claim_id: 'c2', claim_type: 'root_cause', content: 'b', supports: ['ev1'] },
      { ...b, event_id: 'e6', seq: 6, type: 'execution.completed' },
    ]
    const tl = timelineOf(events)
    const { contract, notes } = freezeContract(tl)
    expect(contract.frames.claim).toEqual([{ id: 'claim-root_cause', type: 'root_cause', mustBeSupportedBy: ['source_code'] }])
    expect(notes.join(' ')).not.toContain('交集为空')
    expect(verify(tl, contract).status).toBe('VERIFIED')
  })

  it('同一工具被拒又被调用：不放进 forbiddenTools（否则源执行自己都过不了），而是提示', () => {
    counter = 0
    const b = base()
    const events = [
      { ...b, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
      { ...b, event_id: 'e2', seq: 2, type: 'tool.call.denied', tool_use_id: 't1', tool: 'Bash', input: { command: 'x' }, reason: 'policy' },
      { ...b, event_id: 'e3', seq: 3, type: 'tool.call.requested', tool_use_id: 't2', tool: 'bash', input: { command: 'ls' } },
      { ...b, event_id: 'e4', seq: 4, type: 'execution.completed' },
    ]
    const { contract, notes, skipped } = freezeContract(timelineOf(events))
    expect(contract.frames.action).toEqual({ requiredTools: ['Bash'] })
    expect(notes.join(' ')).toContain('被拒工具（Bash）')
    expect(skipped.join(' ')).toContain('forbiddenTools')
  })

  it('证据类型交集为空时：rule 不带 mustBeSupportedBy，并给出提示', () => {
    counter = 0
    const b = base()
    const events = [
      { ...b, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
      { ...b, event_id: 'e2', seq: 2, type: 'evidence.added', evidence: { id: 'ev1', type: 'source_code', digest: 'sha256:a', source_event_seq: 2 } },
      { ...b, event_id: 'e3', seq: 3, type: 'evidence.added', evidence: { id: 'ev2', type: 'error_log', digest: 'sha256:b', source_event_seq: 3 } },
      { ...b, event_id: 'e4', seq: 4, type: 'claim.submitted', claim_id: 'c1', claim_type: 'root_cause', content: 'a', supports: ['ev1'] },
      { ...b, event_id: 'e5', seq: 5, type: 'claim.submitted', claim_id: 'c2', claim_type: 'root_cause', content: 'b', supports: ['ev2'] },
      { ...b, event_id: 'e6', seq: 6, type: 'execution.completed' },
    ]
    const tl = timelineOf(events)
    const { contract, notes } = freezeContract(tl)
    expect(contract.frames.claim).toEqual([{ id: 'claim-root_cause', type: 'root_cause' }])
    expect(notes.join(' ')).toContain('交集为空')
    expect(verify(tl, contract).status).toBe('VERIFIED')
  })

  it('拒绝非成功执行、多执行、空流', () => {
    counter = 0
    const b = base()
    expect(() => freezeContract(timelineOf([]))).toThrow('非空事件流')
    expect(() =>
      freezeContract(
        timelineOf([
          { ...b, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
          { ...b, event_id: 'e2', seq: 2, type: 'execution.failed', error: 'boom' },
        ]),
      ),
    ).toThrow('终态为 failed')
    expect(() =>
      freezeContract(
        timelineOf([
          { ...b, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
        ]),
      ),
    ).toThrow('没有终态事件')
    expect(() =>
      freezeContract(
        timelineOf([
          { ...base('exec_a'), event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
          { ...base('exec_b'), event_id: 'e2', seq: 1, type: 'execution.created', harness: 'pi' },
        ]),
      ),
    ).toThrow('单个执行')
  })

  it('源执行自身违反失败后原样重试：自检失败拒绝当成功样本', () => {
    counter = 0
    const b = base()
    const events = [
      { ...b, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
      { ...b, event_id: 'e2', seq: 2, type: 'tool.call.requested', tool_use_id: 't1', tool: 'Bash', input: { command: 'node test.js' } },
      { ...b, event_id: 'e3', seq: 3, type: 'tool.call.failed', tool_use_id: 't1', tool: 'Bash', input: { command: 'node test.js' }, error: 'FAIL' },
      { ...b, event_id: 'e4', seq: 4, type: 'tool.call.requested', tool_use_id: 't2', tool: 'Bash', input: { command: 'node test.js' } },
      { ...b, event_id: 'e5', seq: 5, type: 'tool.call.completed', tool_use_id: 't2', tool: 'Bash', input: { command: 'node test.js' }, output: {} },
      { ...b, event_id: 'e6', seq: 6, type: 'execution.completed' },
    ]
    expect(() => freezeContract(timelineOf(events))).toThrow('自检未通过')
  })

  it('反推不出任何 check 时明确报错', () => {
    counter = 0
    const b = base()
    const events = [
      { ...b, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
      { ...b, event_id: 'e2', seq: 2, type: 'task.input', prompt: '只回答一句话' },
      { ...b, event_id: 'e3', seq: 3, type: 'execution.completed', last_message: 'ok' },
    ]
    expect(() => freezeContract(timelineOf(events))).toThrow('反推不出任何 check')
  })

  it('反推的契约本身能通过 ContractSchema 校验', () => {
    const { contract } = freezeContract(timelineOf(richEvents()))
    expect(ContractSchema.safeParse(contract).success).toBe(true)
  })
})
