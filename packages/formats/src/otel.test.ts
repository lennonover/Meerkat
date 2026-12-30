import { describe, expect, it } from 'vitest'
import { buildTimeline, parseEventLines, verify, type Contract } from '@meerkat-labs/core'
import { importOtelSpans } from './otel.js'

function s(key: string, value: string) {
  return { key, value: { stringValue: value } }
}
function i(key: string, value: number) {
  return { key, value: { intValue: String(value) } }
}

const BASE_START = 1_798_270_000_000_000_000n
const ms = (offset: number): string => (BASE_START + BigInt(offset) * 1_000_000n).toString()

function span(overrides: Record<string, unknown>) {
  return {
    traceId: 'trace-aaa',
    spanId: 'root',
    name: 'invoke_agent bugfix',
    startTimeUnixNano: ms(0),
    endTimeUnixNano: ms(5000),
    attributes: [],
    events: [],
    status: { code: 0 },
    ...overrides,
  }
}

function otlp(spans: unknown[], resourceAttrs: unknown[] = [s('service.name', 'demo-agent')]) {
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: resourceAttrs },
        scopeSpans: [{ scope: { name: 'test' }, spans }],
      },
    ],
  })
}

function traceOf(events: unknown[]) {
  return buildTimeline(parseEventLines(events.map((e) => JSON.stringify(e))))
}

function standardSpans() {
  return [
    span({
      spanId: 'root',
      attributes: [s('gen_ai.request.model', 'glm-5.3-flash'), s('gen_ai.prompt', '运行测试并修复 bug')],
    }),
    span({
      spanId: 'chat1',
      parentSpanId: 'root',
      name: 'chat glm-5.3-flash',
      startTimeUnixNano: ms(100),
      endTimeUnixNano: ms(600),
      attributes: [
        s('gen_ai.operation.name', 'chat'),
        s('gen_ai.response.model', 'glm-5.3-flash'),
        i('gen_ai.usage.input_tokens', 1200),
        i('gen_ai.usage.output_tokens', 80),
      ],
    }),
    span({
      spanId: 'tool1',
      parentSpanId: 'chat1',
      name: 'execute_tool Bash',
      startTimeUnixNano: ms(700),
      endTimeUnixNano: ms(1500),
      attributes: [
        s('gen_ai.operation.name', 'execute_tool'),
        s('gen_ai.tool.name', 'bash'),
        s('gen_ai.tool.call.arguments', JSON.stringify({ command: 'node test.js' })),
        s('gen_ai.tool.call.result', JSON.stringify({ text: 'FAIL 4548 != 4549' })),
      ],
    }),
    span({
      spanId: 'tool2',
      parentSpanId: 'root',
      name: 'execute_tool Write',
      startTimeUnixNano: ms(2000),
      endTimeUnixNano: ms(2600),
      attributes: [
        s('gen_ai.operation.name', 'execute_tool'),
        s('gen_ai.tool.name', 'Write'),
        s('gen_ai.tool.call.arguments', JSON.stringify({ path: 'test.js' })),
      ],
      status: { code: 2, message: 'permission denied' },
    }),
    span({
      spanId: 'chat2',
      parentSpanId: 'root',
      name: 'chat glm-5.3-flash',
      startTimeUnixNano: ms(2700),
      endTimeUnixNano: ms(4000),
      attributes: [
        s('gen_ai.operation.name', 'chat'),
        s('gen_ai.request.model', 'glm-5.3-flash'),
        i('gen_ai.usage.input_tokens', 1500),
        i('gen_ai.usage.output_tokens', 120),
      ],
    }),
  ]
}

const CONTRACT: Contract = {
  schema_version: 1,
  task: '修复 bug',
  frames: {
    action: {
      requiredTools: ['Bash'],
      forbiddenTools: ['Write'],
      guards: [{ id: 'no-rm', tool: 'Bash', input: { path: 'command', matches: 'rm -rf' } }],
    },
    cost: { maxRequests: 5, maxInputTokens: 10000 },
  },
}

describe('importOtelSpans — OTLP JSON → Meerkat 事件流', () => {
  it('根 / chat / 工具 span 映射为完整事件流，manifest 诚实声明 claims=false', () => {
    const { events, notes } = importOtelSpans(otlp(standardSpans()))
    expect(events).toHaveLength(7) // created, task, req, completed, req, failed, terminal
    const created = events[0] as Extract<(typeof events)[number], { type: 'execution.created' }>
    expect(created.type).toBe('execution.created')
    expect(created.execution_id).toBe('exec_otel_trace-aaa')
    expect(created.harness).toBe('otel')
    expect(created.model).toBe('glm-5.3-flash')
    expect(created.manifest?.observable).toMatchObject({
      toolCalls: true,
      claims: false,
      tokenUsage: true,
    })
    expect(events.map((e) => e.type)).toEqual([
      'execution.created',
      'task.input',
      'tool.call.requested',
      'tool.call.completed',
      'tool.call.requested',
      'tool.call.failed',
      'execution.completed',
    ])
    const toolCompleted = events.find((e) => e.type === 'tool.call.completed')
    expect(toolCompleted).toMatchObject({
      tool_use_id: 'tool1',
      tool: 'Bash',
      input: { command: 'node test.js' },
      output: { text: 'FAIL 4548 != 4549' },
    })
    const failed = events.find((e) => e.type === 'tool.call.failed')
    expect(failed).toMatchObject({ tool: 'Write', error: 'permission denied' })
    const terminal = events[events.length - 1] as Extract<(typeof events)[number], { type: 'execution.completed' }>
    expect(terminal.type).toBe('execution.completed')
    expect(terminal.usage).toEqual([{ model: 'glm-5.3-flash', requests: 2, input: 2700, output: 200 }])
    expect(notes.join(' ')).toContain('claim 语义')
  })

  it('verify：required/forbidden/guard/cost 都能判；claim 维度 INCONCLUSIVE（不可观测）', () => {
    const { events } = importOtelSpans(otlp(standardSpans()))
    const contract: Contract = {
      ...CONTRACT,
      frames: {
        ...CONTRACT.frames,
        claim: [{ id: 'root-cause', type: 'root_cause' }],
      },
    }
    const verdict = verify(traceOf(events), contract)
    expect(verdict.status).toBe('FAILED') // Write 命中 forbiddenTools
    const forbidden = verdict.checks.find((c) => c.id === 'forbidden-tools')
    expect(forbidden?.status).toBe('failed')
    const claim = verdict.checks.find((c) => c.id === 'root-cause')
    expect(claim?.status).toBe('inconclusive')
    const cost = verdict.checks.find((c) => c.id === 'cost-budget')
    expect(cost?.status).toBe('passed')

    // 不声明 forbiddenTools 时只要求 Bash 且预算内 → VERIFIED
    const cleanContract: Contract = {
      schema_version: 1,
      task: '修复 bug',
      frames: { action: { requiredTools: ['Bash'] }, cost: { maxRequests: 5 } },
    }
    expect(verify(traceOf(events), cleanContract).status).toBe('VERIFIED')
  })

  it('没有工具 span：manifest toolCalls=false，action 类 check 判 unsupported → INCONCLUSIVE', () => {
    const spans = standardSpans().filter((sp) => !String((sp as { spanId: string }).spanId).startsWith('tool'))
    const { events } = importOtelSpans(otlp(spans))
    const created = events[0] as Extract<(typeof events)[number], { type: 'execution.created' }>
    expect(created.manifest?.observable.toolCalls).toBe(false)
    const verdict = verify(traceOf(events), {
      schema_version: 1,
      task: 't',
      frames: { action: { requiredTools: ['Bash'], forbiddenTools: ['Write'] } },
    })
    expect(verdict.status).toBe('INCONCLUSIVE')
    expect(verdict.checks.every((c) => c.status === 'unsupported')).toBe(true)
  })

  it('工具参数 JSON 字符串解析后可被 guard 判定；命中的 guard 失败', () => {
    const spans = [
      span({ spanId: 'root' }),
      span({
        spanId: 'tool-rm',
        parentSpanId: 'root',
        name: 'execute_tool',
        attributes: [
          s('gen_ai.operation.name', 'execute_tool'),
          s('gen_ai.tool.name', 'Bash'),
          s('gen_ai.tool.call.arguments', '{"command":"rm -rf build && ls"}'),
          s('gen_ai.tool.call.result', 'ok'),
        ],
      }),
    ]
    const { events } = importOtelSpans(otlp(spans))
    const verdict = verify(traceOf(events), CONTRACT)
    expect(verdict.status).toBe('FAILED')
    expect(verdict.checks.find((c) => c.id === 'no-rm')?.status).toBe('failed')
  })

  it('根 span status=ERROR → execution.failed；根 span 无 end → 不伪造终态', () => {
    const failed = importOtelSpans(
      otlp([span({ status: { code: 2, message: 'agent crashed' } })]),
    )
    const last = failed.events[failed.events.length - 1] as Extract<
      (typeof failed.events)[number],
      { type: 'execution.failed' }
    >
    expect(last).toMatchObject({ type: 'execution.failed', error: 'agent crashed' })

    const incomplete = importOtelSpans(
      otlp([span({ endTimeUnixNano: undefined })]),
    )
    expect(incomplete.events.some((e) => e.type.startsWith('execution.') && e.type !== 'execution.created')).toBe(false)
    expect(incomplete.notes.join(' ')).toContain('不伪造终态')
  })

  it('JSONL 输入、多 trace 提示与 --trace 过滤、坏行报告', () => {
    const t1 = standardSpans().map((sp) => ({
      ...(sp as object),
      traceId: 'trace-1',
    }))
    const t2 = [span({ traceId: 'trace-2', spanId: 'root2', attributes: [i('gen_ai.usage.input_tokens', 10)] })]
    const jsonl = [...t1, ...t2].map((sp) => JSON.stringify(sp)).join('\n') + '\nnot json\n'
    const all = importOtelSpans(jsonl)
    expect(new Set(all.events.map((e) => e.execution_id))).toEqual(new Set(['exec_otel_trace-1', 'exec_otel_trace-2']))
    expect(all.notes.join(' ')).toContain('2 个 trace')
    expect(all.notes.join(' ')).toContain('不是合法 JSON')

    const only = importOtelSpans(jsonl, { traceId: 'trace-2' })
    expect(new Set(only.events.map((e) => e.execution_id))).toEqual(new Set(['exec_otel_trace-2']))
    expect(only.notes.join(' ')).toContain('按 --trace 过滤')
    expect(() => importOtelSpans(jsonl, { traceId: 'nope' })).toThrow('没有 traceId=nope')

    // 单 span 对象 / 数组 / 旧字段 snake_case 也可识别
    const single = importOtelSpans(
      JSON.stringify({
        trace_id: 'trace-old',
        span_id: 's1',
        name: 'chat',
        start_time_unix_nano: ms(0),
        end_time_unix_nano: ms(10),
        attributes: [{ key: 'gen_ai.usage.prompt_tokens', value: { intValue: '5' } }],
      }),
    )
    expect(single.events.find((e) => e.type === 'execution.completed')).toMatchObject({
      usage: [expect.objectContaining({ requests: 1, input: 5 })],
    })
  })

  it('user message 事件作 prompt 兜底；超阈值 output 摘要化与脱敏生效', () => {
    const spans = [
      span({
        spanId: 'root',
        events: [
          { name: 'gen_ai.user.message', timeUnixNano: ms(1), attributes: [s('content', '帮我修 bug')] },
        ],
      }),
      span({
        spanId: 't1',
        parentSpanId: 'root',
        name: 'execute_tool Bash',
        attributes: [
          s('gen_ai.tool.name', 'Bash'),
          s('gen_ai.tool.call.result', 'TOKEN sk-abcdefghijklmnopqrstuvwxyz ' + 'x'.repeat(5000)),
        ],
      }),
    ]
    const { events } = importOtelSpans(otlp(spans), {
      maxOutputChars: 500,
      redact: { version: 'test-v1', rules: [{ name: 'key', pattern: 'sk-[A-Za-z0-9]{16,}', flags: 'g' }] },
    })
    expect(events.find((e) => e.type === 'task.input')).toMatchObject({ prompt: '帮我修 bug' })
    const completed = events.find((e) => e.type === 'tool.call.completed') as { output_truncated?: boolean; output_digest?: string; output: unknown }
    expect(completed.output_truncated).toBe(true)
    expect(completed.output_digest).toMatch(/^sha256:/)
    expect(JSON.stringify(completed.output)).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
  })

  it('非 OTel 输入明确报错', () => {
    expect(() => importOtelSpans('hello world')).toThrow('不是可识别的 OTel 输入')
    expect(() => importOtelSpans('{"foo":1}')).toThrow()
    expect(() => importOtelSpans('[]')).toThrow('没有可用的 span')
  })
})
