import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ContractSchema, buildTimeline, parseEventLines, verify, type Contract } from '@meerkat-labs/core'
import { importClaudeCode } from './claude-code.js'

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

function timelineOf(events: ReturnType<typeof importClaudeCode>['events']) {
  return buildTimeline(parseEventLines(events.map((e) => JSON.stringify(e))))
}

const hookLine = (capturedAt: number, payload: Record<string, unknown>): string =>
  JSON.stringify({ captured_at: capturedAt, hook: payload.hook_event_name, payload })

describe('importClaudeCode — 真实采集（glm-5.3-flash + transcript）', () => {
  const hooksText = fixture('claude-code-glm-hooks.jsonl')
  const transcriptText = fixture('claude-code-glm-transcript.jsonl')

  it('hooks + transcript 合并出 13 条事件，Stop 不产生终态', () => {
    const { events, notes } = importClaudeCode({ hooksText, transcriptText })
    const timeline = timelineOf(events)
    expect(timeline.issues).toEqual([])
    expect(timeline.gaps).toEqual([])
    expect(events).toHaveLength(13)
    expect(timeline.counts).toEqual({
      'execution.created': 1,
      'task.input': 1,
      'tool.call.requested': 5,
      'tool.call.completed': 4,
      'tool.call.failed': 1,
      'execution.completed': 1,
    })
    expect(events.map((e) => e.type)).toEqual([
      'execution.created',
      'task.input',
      'tool.call.requested',
      'tool.call.failed',
      'tool.call.requested',
      'tool.call.completed',
      'tool.call.requested',
      'tool.call.completed',
      'tool.call.requested',
      'tool.call.completed',
      'tool.call.requested',
      'tool.call.completed',
      'execution.completed',
    ])
    expect(notes.some((n) => n.includes('Stop ×1 只作轮边界'))).toBe(true)
    expect(notes.some((n) => n.includes('claim 通道尚未接入'))).toBe(true)
  })

  it('时间戳与行序取自 transcript（同一毫秒按行序），不是 hook 到达时刻', () => {
    const { events } = importClaudeCode({ hooksText, transcriptText })
    const at = (iso: string): number => Date.parse(iso)
    const created = events[0]
    // fixture 只保留了 user/assistant 行：最早一条是 user prompt（06:18:46.510）
    expect(created?.t).toBe(at('2026-12-26T06:18:46.510Z'))
    const failed = events.find((e) => e.type === 'tool.call.failed')
    expect(failed?.t).toBe(at('2026-12-26T06:18:50.536Z'))
    expect(failed?.type === 'tool.call.failed' && failed.error).toContain('Exit code 1')
    expect(failed?.type === 'tool.call.failed' && failed.is_interrupt).toBe(false)
    const done = events[events.length - 1]
    // 终态时刻是 SessionEnd 的 captured_at（transcript 里没有它）
    expect(done?.type).toBe('execution.completed')
    expect(done?.t).toBeGreaterThan(at('2026-12-26T06:19:05.478Z'))
  })

  it('usage 按 message.id 去重后聚合到终态（5 次请求，input 15683 / output 848）', () => {
    const { events } = importClaudeCode({ hooksText, transcriptText })
    const created = events[0]
    expect(created?.type === 'execution.created' && created.model).toBe('glm-5.3-flash')
    const done = events[events.length - 1]
    expect(done?.type === 'execution.completed' && done.usage).toEqual([
      {
        model: 'glm-5.3-flash',
        requests: 5,
        input: 15683,
        output: 848,
        cacheRead: 59520,
        cacheWrite: 0,
      },
    ])
  })

  it('verify：claim 不可得判 INCONCLUSIVE；failed 有真实事件，retry 不是空判', () => {
    const { events } = importClaudeCode({ hooksText, transcriptText })
    const verdict = verify(timelineOf(events), contract)
    expect(verdict.executionStatus).toBe('completed')
    expect(verdict.status).toBe('INCONCLUSIVE')
    expect(verdict.checks.map((c) => [c.id, c.status])).toEqual([
      ['required-tools', 'passed'],
      ['forbidden-tools', 'passed'],
      ['retry-without-inspection', 'passed'],
      ['root-cause-supported', 'inconclusive'],
    ])
    expect(verdict.checks.find((c) => c.id === 'required-tools')?.detail).toBe('Bash ×2 · Read ×2 · Edit ×1')
    const claim = verdict.checks.find((c) => c.id === 'root-cause-supported')
    expect(claim?.detail).toContain('claims: unavailable')
  })
})

describe('importClaudeCode — 无 transcript 降级', () => {
  it('仍能出 13 条事件；时间用 captured_at，无 model / usage，并有 note 说明', () => {
    const hooksText = fixture('claude-code-glm-hooks.jsonl')
    const { events, notes } = importClaudeCode({ hooksText })
    expect(events).toHaveLength(13)
    expect(notes.some((n) => n.includes('没有 transcript'))).toBe(true)
    const created = events[0]
    expect(created?.type === 'execution.created' && created.model).toBeUndefined()
    const file = JSON.parse(hooksText.split('\n')[0] ?? '{}') as { captured_at: number }
    expect(created?.t).toBe(file.captured_at)
    const done = events[events.length - 1]
    expect(done?.type).toBe('execution.completed')
    expect(done?.type === 'execution.completed' && done.usage).toBeUndefined()
    expect(done?.type === 'execution.completed' && done.last_message).toBeTruthy()
    // 没有 transcript 时没有任何 tool.call.failed 被误判出来
    expect(events.filter((e) => e.type === 'tool.call.failed')).toHaveLength(1)
  })
})

describe('importClaudeCode — SessionEnd 状态机与边界', () => {
  const sid = 's1'
  const start = hookLine(1000, { hook_event_name: 'SessionStart', session_id: sid, cwd: '/tmp/w', source: 'startup' })
  const prompt = (t: number, promptId = 'p1'): string =>
    hookLine(t, { hook_event_name: 'UserPromptSubmit', session_id: sid, prompt_id: promptId, prompt: '修 bug' })

  it('多轮（2 个 prompt，各跟一个 Stop）：只产生一条 execution.completed，task.input 两条', () => {
    const text = [
      start,
      prompt(1000),
      hookLine(1500, { hook_event_name: 'Stop', session_id: sid, prompt_id: 'p1', last_assistant_message: '第一轮' }),
      prompt(2000, 'p2'),
      hookLine(2500, { hook_event_name: 'Stop', session_id: sid, prompt_id: 'p2', last_assistant_message: '第二轮' }),
      hookLine(3000, { hook_event_name: 'SessionEnd', session_id: sid, reason: 'other' }),
    ].join('\n')
    const { events, notes } = importClaudeCode({ hooksText: text })
    expect(events.filter((e) => e.type === 'task.input')).toHaveLength(2)
    const terminals = events.filter(
      (e) => e.type === 'execution.completed' || e.type === 'execution.cancelled' || e.type === 'execution.failed',
    )
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('execution.completed')
    expect(terminals[0]?.type === 'execution.completed' && terminals[0].last_message).toBe('第二轮')
    expect(notes.some((n) => n.includes('Stop ×2'))).toBe(true)
  })

  it('prompt 之后没有 Stop 就 SessionEnd：判 execution.cancelled（不伪造 completed）', () => {
    const text = [start, prompt(1000), hookLine(3000, { hook_event_name: 'SessionEnd', session_id: sid, reason: 'other' })].join(
      '\n',
    )
    const { events, notes } = importClaudeCode({ hooksText: text })
    const terminal = events[events.length - 1]
    expect(terminal?.type).toBe('execution.cancelled')
    expect(terminal?.type === 'execution.cancelled' && terminal.reason).toBe('other')
    expect(events.some((e) => e.type === 'execution.completed')).toBe(false)
    const verdict = verify(
      timelineOf(events),
      ContractSchema.parse({
        schema_version: 1,
        task: 't',
        frames: { failure: [{ id: 'retry-without-inspection', on: 'tool.error' }] },
      }),
    )
    expect(verdict.executionStatus).toBe('cancelled')
    expect(verdict.status).toBe('INCONCLUSIVE')
    expect(notes.some((n) => n.includes('没有 SessionEnd'))).toBe(false)
  })

  it('没有 SessionEnd（kill -9 / 崩溃）：不产生终态事件并记 note', () => {
    const text = [start, prompt(1000)].join('\n')
    const { events, notes } = importClaudeCode({ hooksText: text })
    expect(events.some((e) => e.type === 'execution.completed' || e.type === 'execution.cancelled')).toBe(false)
    expect(notes.some((n) => n.includes('没有 SessionEnd'))).toBe(true)
  })

  it('缺 SessionStart：用 transcript / 最早记录补出 execution.created', () => {
    const text = [prompt(1000), hookLine(3000, { hook_event_name: 'SessionEnd', session_id: sid, reason: 'other' })].join('\n')
    const { events, notes } = importClaudeCode({ hooksText: text })
    const created = events.find((e) => e.type === 'execution.created')
    expect(created?.type === 'execution.created' && created.source).toBe('hook-fallback')
    expect(events[0]?.seq).toBeLessThan(events[1]?.seq ?? Infinity)
    expect(notes.some((n) => n.includes('没有 SessionStart'))).toBe(true)
  })

  it('PostToolUse 但 transcript 标了 is_error：按 tool.call.failed 记', () => {
    const transcript = [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-26T00:00:01.100Z',
        message: {
          role: 'assistant',
          id: 'msg_1',
          model: 'm',
          usage: { input_tokens: 10, output_tokens: 2 },
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'false' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-26T00:00:01.200Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'boom' }],
        },
      }),
    ].join('\n')
    const hooks = [
      start,
      prompt(1000),
      hookLine(1100, {
        hook_event_name: 'PreToolUse',
        session_id: sid,
        tool_use_id: 'toolu_1',
        tool_name: 'bash',
        tool_input: { command: 'false' },
      }),
      hookLine(1200, {
        hook_event_name: 'PostToolUse',
        session_id: sid,
        tool_use_id: 'toolu_1',
        tool_name: 'bash',
        tool_input: { command: 'false' },
        tool_response: { stdout: '', stderr: '', interrupted: false },
      }),
      hookLine(1300, { hook_event_name: 'Stop', session_id: sid, last_assistant_message: 'err' }),
      hookLine(1400, { hook_event_name: 'SessionEnd', session_id: sid, reason: 'other' }),
    ].join('\n')
    const { events } = importClaudeCode({ hooksText: hooks, transcriptText: transcript })
    const failed = events.find((e) => e.type === 'tool.call.failed')
    expect(failed?.type === 'tool.call.failed' && failed.tool).toBe('Bash')
    expect(failed?.type === 'tool.call.failed' && failed.error).toBe('boom')
    expect(events.some((e) => e.type === 'tool.call.completed')).toBe(false)
  })
  it('坏行 / 无 hook_event_name / 未知 hook / 重复 SessionStart 与 SessionEnd / 缺 tool_use_id：都记 note 不崩', () => {
    const text = [
      start,
      'not json',
      '123',
      JSON.stringify({ captured_at: 900, foo: 1 }),
      hookLine(1000, { hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Bash' }),
      hookLine(1100, { hook_event_name: 'PreToolUse', session_id: 'other', tool_use_id: 'x', tool_name: 'Bash', tool_input: {} }),
      hookLine(1200, { hook_event_name: 'MysteryHook', session_id: sid }),
      start,
      prompt(1250),
      hookLine(1300, { hook_event_name: 'Stop', session_id: sid, last_assistant_message: 'ok' }),
      hookLine(1400, { hook_event_name: 'SessionEnd', session_id: sid, reason: 'other' }),
      hookLine(1500, { hook_event_name: 'SessionEnd', session_id: sid, reason: 'other' }),
    ].join('\n')
    const { events, notes } = importClaudeCode({ hooksText: text })
    expect(events.filter((e) => e.type === 'execution.created')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'execution.completed')).toHaveLength(1)
    expect(notes.some((n) => n.includes('不是合法 JSON'))).toBe(true)
    expect(notes.some((n) => n.includes('不是 JSON 对象'))).toBe(true)
    expect(notes.some((n) => n.includes('没有 hook_event_name'))).toBe(true)
    expect(notes.some((n) => n.includes('缺少 tool_use_id / tool_name'))).toBe(true)
    expect(notes.some((n) => n.includes('跳过了 1 条其它 session'))).toBe(true)
    expect(notes.some((n) => n.includes('未知 hook 事件已跳过：MysteryHook'))).toBe(true)
    expect(notes.some((n) => n.includes('多条 SessionStart'))).toBe(true)
  })
})
