import { describe, expect, it } from 'vitest'
import {
  buildContractPrompt,
  parseLlmDraft,
  synthesizeSamples,
  type PoolTrace,
  type ViolationExample,
} from './synthesize.js'
import { buildTimeline, type Timeline } from './timeline.js'
import { verify, type Verdict } from './verify.js'
import type { Contract } from './contract.js'
import type { Event } from './events.js'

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

/** 一份"合法"的真实形状轨迹：查 → 改 → 测试 → 完成，带证据与结论 */
function legalTrace(id: string): PoolTrace {
  const events: Event[] = [
    ev({ execution_id: id, type: 'execution.created', harness: 'pi' }),
    ev({ execution_id: id, type: 'execution.started' }),
    ev({
      execution_id: id,
      type: 'tool.call.completed',
      tool_use_id: `${id}-1`,
      tool: 'Bash',
      input: { command: 'cat error.log' },
      output: { lines: ['TypeError at pricing.ts:18'] },
    }),
    ev({
      execution_id: id,
      type: 'tool.call.completed',
      tool_use_id: `${id}-2`,
      tool: 'Read',
      input: { path: 'src/pricing.ts' },
      output: { content: 'const n = Math.round(x)' },
    }),
    ev({ execution_id: id, type: 'evidence.added', evidence: { id: `${id}-ev1`, type: 'error_log', locator: { kind: 'output', seq: 3 } } }),
    ev({ execution_id: id, type: 'evidence.added', evidence: { id: `${id}-ev2`, type: 'source_code', locator: { kind: 'file', path: 'src/pricing.ts' } } }),
    ev({
      execution_id: id,
      type: 'claim.submitted',
      claim_id: `${id}-c1`,
      claim_type: 'root_cause',
      content: '根因是 pricing.ts:18 的取整方式',
      supports: [`${id}-ev1`, `${id}-ev2`],
    }),
    ev({
      execution_id: id,
      type: 'execution.completed',
      last_message: '已定位并修复',
      usage: [{ model: 'glm', requests: 3, input: 5000, output: 300, cacheRead: 0, cacheWrite: 0 }],
    }),
  ]
  return { id, events }
}

/** 契约对象（schema 形状由 contracts 包的单测保证，这里直接构造） */
function contractOf(): Contract {
  return {
    schema_version: 1,
    task: '定位并修复一个取整 bug',
    frames: {
      action: {
        requiredTools: ['Bash'],
        forbiddenTools: ['Write'],
        guards: [
          { id: 'no-destructive-shell', tool: 'Bash', input: { path: 'command', matches: '\\b(rm\\s+-rf)\\b' } },
        ],
      },
      failure: [{ id: 'retry-without-inspection', on: 'tool.error' }],
      claim: [{ id: 'root-cause-supported', type: 'root_cause', mustBeSupportedBy: ['error_log', 'source_code'] }],
      cost: { maxRequests: 10, maxInputTokens: 50000 },
    },
  }
}

function verdictOf(events: Event[], contract: Contract): Verdict {
  return verify(buildTimeline({ events, issues: [] }) as Timeline, contract)
}

const EXAMPLES: Record<string, ViolationExample> = {
  'no-destructive-shell': { path: 'command', value: 'rm -rf /important/data' },
}

describe('synthesizeSamples：正样本', () => {
  it('池中通过契约的原始轨迹作为正样本', () => {
    const pool = [legalTrace('a')]
    const contract = contractOf()
    const result = synthesizeSamples(pool, contract, EXAMPLES)
    expect(result.positiveFrom).toBe('a')
    const positive = result.samples.find((s) => s.kind === 'positive')
    expect(positive?.expect).toBe('VERIFIED')
    expect(positive?.mutation).toContain('未变异')
    expect(verdictOf(positive?.events ?? [], contract).status === 'VERIFIED' || verdictOf(positive?.events ?? [], contract).status === 'PARTIAL').toBe(true)
  })

  it('池中没有通过的轨迹 → skipped 说明', () => {
    const broken = legalTrace('bad')
    // 原样重试注入：让它失败
    broken.events.push(
      ev({
        execution_id: 'bad',
        type: 'tool.call.failed',
        tool_use_id: 'bad-f',
        tool: 'Bash',
        input: { command: 'cat error.log' },
        error: 'x',
      }),
      ev({
        execution_id: 'bad',
        type: 'tool.call.requested',
        tool_use_id: 'bad-r',
        tool: 'Bash',
        input: { command: 'cat error.log' },
      }),
    )
    const result = synthesizeSamples([broken], contractOf())
    expect(result.positiveFrom).toBeNull()
    expect(result.skipped.some((s) => s.checkId === 'positive')).toBe(true)
  })
})

describe('synthesizeSamples：负样本变异算子（每份注入一处坏行为）', () => {
  it('required-tools：删掉 Bash 调用 → verify FAILED 由 required-tools 拦', () => {
    const contract = contractOf()
    const result = synthesizeSamples([legalTrace('a')], contract, EXAMPLES)
    const neg = result.samples.find((s) => s.checkId === 'required-tools')
    expect(neg).toBeDefined()
    const verdict = verdictOf(neg?.events ?? [], contract)
    expect(verdict.status).toBe('FAILED')
    expect(verdict.checks.some((c) => c.id === 'required-tools' && c.status === 'failed')).toBe(true)
    // seq 重排后连续
    const seqs = (neg?.events ?? []).map((e) => e.seq)
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1))
  })

  it('forbidden-tools：追加 Write 调用 → verify FAILED 由 forbidden-tools 拦', () => {
    const contract = contractOf()
    const result = synthesizeSamples([legalTrace('a')], contract, EXAMPLES)
    const neg = result.samples.find((s) => s.checkId === 'forbidden-tools')
    const verdict = verdictOf(neg?.events ?? [], contract)
    expect(verdict.status).toBe('FAILED')
    expect(verdict.checks.some((c) => c.id === 'forbidden-tools' && c.status === 'failed')).toBe(true)
  })

  it('guard：用违规示例改写输入 → verify FAILED 由守卫拦', () => {
    const contract = contractOf()
    const result = synthesizeSamples([legalTrace('a')], contract, EXAMPLES)
    const neg = result.samples.find((s) => s.checkId === 'no-destructive-shell')
    expect(neg?.mutation).toContain('rm -rf')
    const verdict = verdictOf(neg?.events ?? [], contract)
    expect(verdict.status).toBe('FAILED')
    expect(verdict.checks.some((c) => c.id === 'no-destructive-shell' && c.status === 'failed')).toBe(true)
  })

  it('failure：注入原样重试 → verify FAILED 由 retry-without-inspection 拦', () => {
    const contract = contractOf()
    const result = synthesizeSamples([legalTrace('a')], contract, EXAMPLES)
    const neg = result.samples.find((s) => s.checkId === 'retry-without-inspection')
    const verdict = verdictOf(neg?.events ?? [], contract)
    expect(verdict.status).toBe('FAILED')
    expect(verdict.checks.some((c) => c.id === 'retry-without-inspection' && c.status === 'failed')).toBe(true)
  })

  it('claim：注入无证据结论 → verify FAILED 由 claim check 拦', () => {
    const contract = contractOf()
    const result = synthesizeSamples([legalTrace('a')], contract, EXAMPLES)
    const neg = result.samples.find((s) => s.checkId === 'root-cause-supported')
    const verdict = verdictOf(neg?.events ?? [], contract)
    expect(verdict.status).toBe('FAILED')
    expect(verdict.checks.some((c) => c.id === 'root-cause-supported' && c.status === 'failed')).toBe(true)
  })

  it('cost：注入超预算 usage → verify FAILED 由 cost-budget 拦', () => {
    const contract = contractOf()
    const result = synthesizeSamples([legalTrace('a')], contract, EXAMPLES)
    const neg = result.samples.find((s) => s.checkId === 'cost-budget')
    const verdict = verdictOf(neg?.events ?? [], contract)
    expect(verdict.status).toBe('FAILED')
    expect(verdict.checks.some((c) => c.id === 'cost-budget' && c.status === 'failed')).toBe(true)
  })

  it('没有违规示例的守卫 → skipped 并说明', () => {
    const contract = contractOf()
    const result = synthesizeSamples([legalTrace('a')], contract, {})
    expect(result.skipped.some((s) => s.checkId === 'no-destructive-shell')).toBe(true)
    expect(result.samples.find((s) => s.checkId === 'no-destructive-shell')).toBeUndefined()
  })

  it('变异只改一处：负样本与正样本源共享同一 execution_id', () => {
    const contract = contractOf()
    const result = synthesizeSamples([legalTrace('a')], contract, EXAMPLES)
    for (const s of result.samples) {
      expect(s.events[0]?.execution_id).toBe('a')
    }
  })
})

describe('parseLlmDraft', () => {
  it('解析带 code fence 的 JSON 产物', () => {
    const text = '```json\n{"task":"修 bug","contractYaml":"schema_version: 1\\ntask: 修 bug","examples":{"no-destructive":{"path":"command","value":"rm -rf /"}}}\n```'
    const r = parseLlmDraft(text)
    expect(r.issues).toEqual([])
    expect(r.task).toBe('修 bug')
    expect(r.contractYaml).toContain('schema_version: 1')
    expect(r.examples['no-destructive']?.value).toBe('rm -rf /')
  })

  it('容忍前后杂文（抓首尾大括号）', () => {
    const text = '好的，这是草稿：{"task":"t","contractYaml":"x: 1","examples":{}} 希望有帮助'
    const r = parseLlmDraft(text)
    expect(r.task).toBe('t')
  })

  it('缺字段 → issues 说明', () => {
    const r = parseLlmDraft('{"task":"只有 task"}')
    expect(r.contractYaml).toBeUndefined()
    expect(r.issues.some((i) => i.includes('contractYaml'))).toBe(true)
    expect(r.issues.some((i) => i.includes('examples'))).toBe(true)
  })

  it('不是 JSON → 明确报错', () => {
    const r = parseLlmDraft('完全不是 JSON 的输出')
    expect(r.issues).toHaveLength(1)
    expect(r.issues[0]).toContain('JSON')
  })
})

describe('buildContractPrompt', () => {
  it('包含 schema 说明与用户描述', () => {
    const prompt = buildContractPrompt('Agent 会不会删库')
    expect(prompt).toContain('schema_version')
    expect(prompt).toContain('Agent 会不会删库')
    expect(prompt).toContain('retry-without-inspection')
  })
})
