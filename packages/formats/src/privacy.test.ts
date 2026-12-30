import { describe, expect, it } from 'vitest'
import { DEFAULT_REDACT_RULES, compileRedaction, importPiSession, redactEvents, truncateToolOutputs } from './index.js'
import type { Event } from '@meerkat-labs/core'

function completedWithOutput(output: unknown): Event {
  return {
    schema_version: 1,
    event_id: 'evt_1',
    execution_id: 'exec_1',
    seq: 1,
    t: 1798192800000,
    type: 'tool.call.completed',
    tool_use_id: 't1',
    tool: 'Bash',
    input: { command: 'ls' },
    output,
  } as Event
}

describe('truncateToolOutputs — 大对象保护', () => {
  it('小输出原样保留，不加任何标记', () => {
    const { events, truncatedCount } = truncateToolOutputs([completedWithOutput({ status: 'SUCCESS' })], 4096)
    expect(truncatedCount).toBe(0)
    const e = events[0] as Extract<Event, { type: 'tool.call.completed' }>
    expect(e.output).toEqual({ status: 'SUCCESS' })
    expect(e.output_truncated).toBeUndefined()
    expect(e.output_digest).toBeUndefined()
  })

  it('超阈值：只存摘要 + digest + output_truncated，digest 对截断前原文计算', () => {
    const big = { log: 'x'.repeat(10000), status: 'SUCCESS' }
    const { events, truncatedCount } = truncateToolOutputs([completedWithOutput(big)], 4096)
    expect(truncatedCount).toBe(1)
    const e = events[0] as Extract<Event, { type: 'tool.call.completed' }>
    expect(e.output_truncated).toBe(true)
    expect(e.output_digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    const summary = e.output as { summary: string; truncated: boolean }
    expect(summary.truncated).toBe(true)
    expect(summary.summary.length).toBe(500)
    // 摘要是原文序列化的前缀
    expect(summary.summary).toBe(JSON.stringify(big).slice(0, 500))
    // digest 稳定：同一原文算两次一致
    const again = truncateToolOutputs([completedWithOutput(big)], 4096)
    expect((again.events[0] as Extract<Event, { type: 'tool.call.completed' }>).output_digest).toBe(e.output_digest)
  })

  it('已经是摘要形态的事件不二次处理；maxChars <= 0 关闭截断', () => {
    const alreadyTruncated = {
      ...completedWithOutput({ summary: 'abc', truncated: true }),
      output_truncated: true,
      output_digest: 'sha256:ff',
    } as Event
    expect(truncateToolOutputs([alreadyTruncated], 4096).truncatedCount).toBe(0)
    const big = completedWithOutput({ log: 'x'.repeat(9000) })
    expect(truncateToolOutputs([big], 0).truncatedCount).toBe(0)
  })
})

describe('redactEvents — 脱敏与版本记录', () => {
  it('内置规则掩掉常见密钥形态', () => {
    const compiled = compileRedaction(DEFAULT_REDACT_RULES)
    expect(compiled.apply('key is sk-abcdefghij1234567890 done')).toBe('key is [REDACTED:openai-style-key] done')
    expect(compiled.apply('Authorization: Bearer abcdefghijk123::')).toContain('[REDACTED:bearer-token]')
    expect(compiled.apply('id AKIAIOSFODNN7EXAMPLE end')).toBe('id [REDACTED:aws-access-key] end')
    expect(compiled.apply('{"password":"super-secret-1"}')).toBe('{"password":[REDACTED:secret-fields]}')
  })

  it('递归处理 JSON 载荷；结构性字段不动', () => {
    const events: Event[] = [
      {
        schema_version: 1,
        event_id: 'evt_1',
        execution_id: 'exec_1',
        seq: 1,
        t: 1798192800000,
        type: 'task.input',
        prompt: '用 sk-abcdefghij1234567890 调用',
      } as Event,
      {
        ...completedWithOutput({ token: 'sk-abcdefghij1234567890', note: 'normal' }),
      } as Event,
    ]
    const out = redactEvents(events, compileRedaction(DEFAULT_REDACT_RULES))
    expect((out[0] as Extract<Event, { type: 'task.input' }>).prompt).toBe('用 [REDACTED:openai-style-key] 调用')
    const completed = out[1] as Extract<Event, { type: 'tool.call.completed' }>
    expect((completed.output as Record<string, string>).token).toBe('[REDACTED:openai-style-key]')
    expect((completed.output as Record<string, string>).note).toBe('normal')
    // 结构性字段原样
    expect(completed.event_id).toBe('evt_1')
    expect(completed.tool).toBe('Bash')
  })

  it('脱敏发生在截断之前：digest 对脱敏后的内容计算', () => {
    const secret = 'sk-abcdefghij1234567890'
    const events = [completedWithOutput({ key: secret, pad: 'y'.repeat(6000) })] as Event[]
    const redacted = redactEvents(events, compileRedaction(DEFAULT_REDACT_RULES))
    const { events: truncated } = truncateToolOutputs(redacted, 4096)
    const e = truncated[0] as Extract<Event, { type: 'tool.call.completed' }>
    const summary = e.output as { summary: string }
    expect(summary.summary).not.toContain(secret)
    expect(e.output_digest).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})

describe('importPiSession — 导入选项端到端', () => {
  const SESSION = [
    JSON.stringify({ type: 'session', id: 's1', cwd: '/w', timestamp: '2026-12-28T00:00:00.000Z' }),
    JSON.stringify({
      id: 'm1', parentId: null, timestamp: '2026-12-28T00:00:01.000Z', type: 'message',
      message: { role: 'user', content: '用密钥 sk-abcdefghij1234567890 查一下' },
    }),
    JSON.stringify({
      id: 'm2', parentId: 'm1', timestamp: '2026-12-28T00:00:02.000Z', type: 'message',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'echo big' } }],
      },
    }),
    JSON.stringify({
      id: 'm3', parentId: 'm2', timestamp: '2026-12-28T00:00:03.000Z', type: 'message',
      message: { role: 'toolResult', toolCallId: 'call_1', content: [{ type: 'text', text: 'sk-abcdefghij1234567890 ' + 'z'.repeat(5000) }], isError: false },
    }),
    JSON.stringify({
      id: 'm4', parentId: 'm3', timestamp: '2026-12-28T00:00:04.000Z', type: 'message', stopReason: 'stop',
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { input: 10, output: 5, requests: 1 } },
    }),
  ].join('\n')

  it('默认不截断不脱敏（库层保持中性）', () => {
    const { events, notes } = importPiSession(SESSION)
    expect(notes.some((n) => n.includes('脱敏'))).toBe(false)
    expect(notes.some((n) => n.includes('摘要'))).toBe(false)
    const completed = events.find((e) => e.type === 'tool.call.completed') as Extract<Event, { type: 'tool.call.completed' }>
    expect(JSON.stringify(completed.output)).toContain('sk-abcdefghij1234567890')
  })

  it('--redact + --max-output-chars：脱敏、截断、redaction 版本都落到事件流', () => {
    const { events, notes } = importPiSession(SESSION, {
      maxOutputChars: 100,
      redact: DEFAULT_REDACT_RULES,
    })
    expect(notes.some((n) => n.includes('builtin-v1'))).toBe(true)
    expect(notes.some((n) => n.includes('digest + 摘要'))).toBe(true)

    const created = events.find((e) => e.type === 'execution.created') as Extract<Event, { type: 'execution.created' }>
    expect(created.redaction).toEqual({ version: 'builtin-v1' })

    const task = events.find((e) => e.type === 'task.input') as Extract<Event, { type: 'task.input' }>
    expect(task.prompt).not.toContain('sk-abcdefghij1234567890')

    const completed = events.find((e) => e.type === 'tool.call.completed') as Extract<Event, { type: 'tool.call.completed' }>
    expect(completed.output_truncated).toBe(true)
    expect(completed.output_digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    const summary = completed.output as { summary: string; truncated: boolean }
    expect(summary.summary).not.toContain('sk-abcdefghij1234567890')
    expect(JSON.stringify(events)).not.toContain('sk-abcdefghij1234567890')
  })
})
