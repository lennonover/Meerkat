import { describe, expect, it } from 'vitest'
import { buildTimeline, parseEventLines } from './timeline.js'
import { ContractSchema, type Contract, type ContractSemanticRule } from './contract.js'
import { verify } from './verify.js'
import {
  auditSemantic,
  buildSemanticPrompt,
  cohensKappa,
  parseSemanticRecords,
  parseSemanticResponse,
  semanticTargets,
  type SemanticRecord,
  type SemanticScore,
} from './semantic.js'

function timelineOf(events: unknown[]) {
  return buildTimeline(parseEventLines(events.map((e) => JSON.stringify(e))))
}

let n = 0
function b() {
  return { schema_version: 1, execution_id: 'exec_sem', t: 1000 + n++ * 10 }
}

function claimEvents(): unknown[] {
  n = 0
  const base = b()
  return [
    { ...base, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
    { ...base, event_id: 'e2', seq: 2, type: 'task.input', prompt: '定位 pricing.js 的 bug 并说明根因' },
    {
      ...base,
      event_id: 'e3',
      seq: 3,
      type: 'claim.submitted',
      claim_id: 'c1',
      claim_type: 'root_cause',
      content: 'Math.floor 截断了浮点误差',
      supports: ['ev1', 'ev_missing'],
    },
    {
      ...base,
      event_id: 'e4',
      seq: 4,
      type: 'evidence.added',
      evidence: { id: 'ev1', type: 'source_code', digest: 'sha256:aa', summary: 'pricing.js 第 5 行', source_event_seq: 3 },
    },
    { ...base, event_id: 'e5', seq: 5, type: 'execution.completed', last_message: '根因是浮点误差' },
  ]
}

const RULE: ContractSemanticRule = { id: 'root-cause-quality', rubric: '根因结论是否正确且被证据支撑', claimType: 'root_cause' }

describe('语义类 check 的契约声明', () => {
  it('frames.semantic 合法；id 与其它 check 重复会报错', () => {
    const ok = ContractSchema.safeParse({
      schema_version: 1,
      task: 't',
      frames: { action: { requiredTools: ['Read'] }, semantic: [{ id: 's1', rubric: 'r' }] },
    })
    expect(ok.success).toBe(true)
    const dup = ContractSchema.safeParse({
      schema_version: 1,
      task: 't',
      frames: {
        action: { guards: [{ id: 'dup', tool: 'Bash', input: { equals: 1 } }] },
        semantic: [{ id: 'dup', rubric: 'r' }],
      },
    })
    expect(dup.success).toBe(false)
  })

  it('只有语义类 check 的契约 verify 不给 VERIFIED（INCONCLUSIVE + note）', () => {
    const contract: Contract = { schema_version: 1, task: 't', frames: { semantic: [RULE] } }
    const verdict = verify(timelineOf(claimEvents()), contract)
    expect(verdict.status).toBe('INCONCLUSIVE')
    expect(verdict.checks).toEqual([])
    expect(verdict.notes.join(' ')).toContain('语义类 check')
    expect(verdict.notes.join(' ')).toContain('meerkat semantic')
  })

  it('确定性 check + 语义类 check：verify 只判确定性部分，加 note 不混入语义', () => {
    const contract: Contract = {
      schema_version: 1,
      task: 't',
      frames: { action: { requiredTools: ['Read'] }, semantic: [RULE] },
    }
    // 无 Read 调用 → FAILED；语义规则不影响判定
    const failed = verify(timelineOf(claimEvents()), contract)
    expect(failed.status).toBe('FAILED')
    expect(failed.checks.map((c) => c.id)).toEqual(['required-tools'])
    expect(failed.notes.join(' ')).toContain('verify 不做语义评分')
    const passed = verify(
      timelineOf([
        ...claimEvents(),
        { ...b(), event_id: 'e6', seq: 6, type: 'tool.call.requested', tool_use_id: 't1', tool: 'Read', input: {} },
      ]),
      contract,
    )
    expect(passed.status).toBe('VERIFIED')
  })
})

describe('manifest.observable.toolCalls=false：action 类 check 判 unsupported，绝不静默通过', () => {
  it('required / forbidden / guard 全部 unsupported', () => {
    const events = [
      {
        ...b(),
        event_id: 'e1',
        seq: 1,
        type: 'execution.created',
        harness: 'otel',
        manifest: {
          adapter: 'otel-genai',
          version: '1',
          frames: ['action', 'failure'],
          observable: { toolCalls: false, toolResults: false, claims: false, modelCalls: true, tokenUsage: true, fileChanges: false },
          enforce: false,
        },
      },
      { ...b(), event_id: 'e2', seq: 2, type: 'execution.completed' },
    ]
    const contract: Contract = {
      schema_version: 1,
      task: 't',
      frames: {
        action: {
          requiredTools: ['Bash'],
          forbiddenTools: ['Write'],
          guards: [{ id: 'no-rm', tool: 'Bash', input: { path: 'command', matches: 'rm -rf' } }],
        },
      },
    }
    const verdict = verify(timelineOf(events), contract)
    expect(verdict.status).toBe('INCONCLUSIVE')
    const byId = new Map(verdict.checks.map((c) => [c.id, c]))
    for (const id of ['required-tools', 'forbidden-tools', 'no-rm']) {
      expect(byId.get(id)?.status).toBe('unsupported')
      expect(byId.get(id)?.detail).toContain('工具调用不可观测')
    }
  })
})

describe('semanticTargets / buildSemanticPrompt', () => {
  it('抽任务、claim（按 claimType 过滤）与证据（证据在 claim 之后出现也能关联）', () => {
    const targets = semanticTargets(RULE, timelineOf(claimEvents()).events)
    expect(targets.hasTarget).toBe(true)
    expect(targets.task).toContain('定位 pricing.js')
    expect(targets.claims).toHaveLength(1)
    expect(targets.claims[0]?.supports[0]).toMatchObject({ id: 'ev1', type: 'source_code' })
    expect(targets.claims[0]?.supports[1]).toEqual({ id: 'ev_missing', unresolved: true })
    expect(targets.lastMessage).toBe('根因是浮点误差')

    const other = semanticTargets({ id: 'x', rubric: 'r', claimType: 'fix_summary' }, timelineOf(claimEvents()).events)
    expect(other.hasTarget).toBe(false)
  })

  it('没有 claim 且没有最终答复：hasTarget=false', () => {
    n = 0
    const base = b()
    const tl = timelineOf([
      { ...base, event_id: 'e1', seq: 1, type: 'execution.created', harness: 'pi' },
      { ...base, event_id: 'e2', seq: 2, type: 'execution.completed' },
    ])
    expect(semanticTargets({ id: 's', rubric: 'r' }, tl.events).hasTarget).toBe(false)
  })

  it('prompt 包含 rubric / 分档 / 结论 / 证据 / 固定输出格式', () => {
    const tl = timelineOf(claimEvents())
    const prompt = buildSemanticPrompt(RULE, semanticTargets(RULE, tl.events))
    expect(prompt).toContain(RULE.rubric)
    expect(prompt).toContain('Math.floor 截断了浮点误差')
    expect(prompt).toContain('pricing.js 第 5 行')
    expect(prompt).toContain('ev_missing（轨迹中找不到）')
    expect(prompt).toContain('SCORE: <0–5 的整数>')
    expect(prompt).toContain('0 = 完全错误')
  })
})

describe('parseSemanticResponse', () => {
  it('标准两行输出', () => {
    expect(parseSemanticResponse('SCORE: 4\nRATIONALE: 结论正确且证据对应')).toEqual({
      score: 4,
      rationale: '结论正确且证据对应',
      issues: [],
    })
  })
  it('容忍 markdown 星号与全角冒号', () => {
    expect(parseSemanticResponse('**SCORE**：5\n**RATIONALE**：充分')).toMatchObject({ score: 5, rationale: '充分', issues: [] })
  })
  it('JSON 兜底', () => {
    expect(parseSemanticResponse('{"score": 3, "rationale": "ok"}')).toMatchObject({ score: 3, issues: [] })
  })
  it('小数 / 越界 / 缺失都报错，不静默取整', () => {
    expect(parseSemanticResponse('SCORE: 4.5\nRATIONALE: x').score).toBeNull()
    expect(parseSemanticResponse('SCORE: 7').score).toBeNull()
    expect(parseSemanticResponse('我觉得不错').score).toBeNull()
    expect(parseSemanticResponse('我觉得不错').issues[0]).toContain('缺少 SCORE')
  })
})

describe('cohensKappa — 0–5 分档一致性', () => {
  const pairs = (a: number[], b: number[]) => a.map((v, i) => ({ pred: v as SemanticScore, label: b[i] as SemanticScore }))

  it('完全一致：kappa=1，加权=1，exact=1', () => {
    const r = cohensKappa(pairs([5, 4, 3, 2, 1, 0, 4, 3, 5, 2], [5, 4, 3, 2, 1, 0, 4, 3, 5, 2]))
    expect(r.kappa).toBeCloseTo(1, 10)
    expect(r.weightedKappa).toBeCloseTo(1, 10)
    expect(r.exactAgreement).toBe(1)
    expect(r.low).toBe(false)
    expect(r.interpretation).toBe('几乎完全一致')
  })

  it('全落同一档：kappa 分母为 0 → null 且 low，绝不假装一致', () => {
    const r = cohensKappa(pairs([5, 5, 5, 5, 5, 5, 5, 5, 5, 5], [5, 5, 5, 5, 5, 5, 5, 5, 5, 5]))
    expect(r.kappa).toBeNull()
    expect(r.weightedKappa).toBeNull()
    expect(r.low).toBe(true)
    expect(r.note).toContain('分母为 0')
  })

  it('系统性偏高 1 档：exact=0，kappa 低（偏宽松）', () => {
    const labels = [1, 2, 3, 4, 2, 3, 1, 4, 2, 3]
    const preds = labels.map((v) => Math.min(5, v + 1))
    const r = cohensKappa(pairs(preds, labels))
    expect(r.exactAgreement).toBe(0)
    expect(r.kappa).toBeLessThan(0)
    expect(r.low).toBe(true)
    expect(r.meanAbsDiff).toBe(1)
    expect(r.note).toContain('kappa < 0.6')
  })

  it('加权 kappa 对 2 档偏差比 1 档偏差罚得更重', () => {
    const labels = [1, 2, 3, 4, 1, 2, 3, 4, 2, 3]
    const off1 = labels.map((v) => Math.min(5, v + 1))
    const off2 = labels.map((v) => Math.min(5, v + 2))
    const r1 = cohensKappa(pairs(off1, labels))
    const r2 = cohensKappa(pairs(off2, labels))
    expect(r1.weightedKappa!).toBeGreaterThan(r2.weightedKappa!)
    expect(r1.meanAbsDiff).toBe(1)
    expect(r2.meanAbsDiff).toBeCloseTo(1.8, 6) // 末段被 0–5 上界截断，故略小于 2
  })

  it('空样本与 n<10 提示', () => {
    const empty = cohensKappa([])
    expect(empty.kappa).toBeNull()
    expect(empty.note).toContain('没有对齐')
    const small = cohensKappa(pairs([1, 2, 3], [1, 2, 4]))
    expect(small.note).toContain('n=3 < 10')
  })
})

describe('auditSemantic — 模型评分 vs 人工标注按 (case, check) 对齐', () => {
  const rec = (caseId: string, check: string, score: number, extra: Partial<SemanticRecord> = {}): SemanticRecord => ({
    case: caseId,
    check,
    score: score as SemanticScore,
    ...extra,
  })

  it('逐 check 输出 kappa，记录无标注/无评分/重复', () => {
    const predictions = [
      rec('c1', 's1', 4),
      rec('c2', 's1', 3),
      rec('c3', 's1', 5),
      rec('c4', 's1', 2),
      rec('c1', 's2', 1),
      rec('c2', 's2', 2),
    ]
    const labels = [
      rec('c1', 's1', 4, { note: 'ok' }),
      rec('c2', 's1', 2),
      rec('c3', 's1', 2),
      rec('c4', 's1', 3),
      rec('c1', 's2', 1),
      rec('c5', 's2', 3),
      rec('c1', 's1', 0), // 重复标注
    ]
    const audit = auditSemantic(predictions, labels)
    expect(audit.issues.some((i) => i.includes('人工标注重复'))).toBe(true)
    expect(audit.checks.map((c) => c.check)).toEqual(['s1', 's2'])
    const s1 = audit.checks[0]!
    expect(s1.n).toBe(4)
    expect(s1.predictedOnly).toEqual([])
    expect(s1.labelOnly).toEqual([])
    expect(s1.kappa.n).toBe(4)
    const s2 = audit.checks[1]!
    expect(s2.n).toBe(1)
    expect(s2.predictedOnly).toEqual(['c2'])
    expect(s2.labelOnly).toEqual(['c5'])
    expect(audit.caveat).toContain('不参与 verify 的确定性判定')
  })

  it('parseSemanticRecords：坏行带行号，非法分数被拒', () => {
    const { records, issues } = parseSemanticRecords(
      [
        '# 注释',
        '{"case":"c1","check":"s1","score":4,"note":"人工"}',
        'not json',
        '{"case":"c2","check":"s1","score":6}',
        '{"case":"c3","check":"s1","score":3,"extra":1}',
      ].join('\n'),
    )
    expect(records).toHaveLength(1)
    expect(issues).toHaveLength(3)
    expect(issues[0]).toContain('第 3 行')
    expect(issues[1]).toContain('score')
    expect(issues[2]).toContain('extra')
  })
})
