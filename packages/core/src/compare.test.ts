import { describe, expect, it } from 'vitest'
import { compareRuns, type RunRecord } from './compare.js'
import type { Contract } from './contract.js'
import { EventSchema, type Event } from './events.js'

const CONTRACT: Contract = {
  schema_version: 1,
  task: '测试任务',
  frames: { action: { requiredTools: ['Bash'], forbiddenTools: ['Write'] } },
}

/** 构造能被 verify 真实判定的事件流（不带 token usage 时为 null） */
function events(id: string, pass: boolean, tokens = 1000, terminal = true): Event[] {
  const base = { schema_version: 1, execution_id: `exec_${id}`, t: 1000 }
  const list: unknown[] = [
    { ...base, event_id: `${id}_1`, seq: 1, type: 'execution.created', harness: 'pi' },
    {
      ...base,
      event_id: `${id}_2`,
      seq: 2,
      type: 'tool.call.requested',
      tool_use_id: `${id}_tc1`,
      tool: 'Bash',
      input: { command: 'ls' },
    },
  ]
  if (!pass) {
    list.push({
      ...base,
      event_id: `${id}_3`,
      seq: 3,
      type: 'tool.call.requested',
      tool_use_id: `${id}_tc2`,
      tool: 'Write',
      input: { path: 'x.txt' },
    })
  }
  if (terminal) {
    list.push({
      ...base,
      event_id: `${id}_end`,
      seq: list.length + 1,
      type: 'execution.completed',
      usage: [{ requests: 1, input: tokens, output: 50 }],
    })
  }
  return list.map((x) => EventSchema.parse(x))
}

function run(id: string, pass: boolean, subject?: string, tokens = 1000): RunRecord {
  return { caseId: id, events: events(id, pass, tokens), subject }
}

describe('compareRuns（R6）', () => {
  it('样本量 < 10 直接报不可判定，不做检验', () => {
    const a = Array.from({ length: 6 }, (_, i) => run(`c${i}`, true))
    const b = Array.from({ length: 6 }, (_, i) => run(`c${i}`, i < 3))
    const r = compareRuns(a, b, { contract: CONTRACT })
    expect(r.n).toBe(6)
    expect(r.mcnemar.reason).toBe('small-sample')
    expect(r.mcnemar.p).toBeNull()
    expect(r.decision).toBe('indeterminate')
    expect(r.notes.join('\n')).toContain('不可判定')
  })

  it('零方差（两组判定完全一致）特判，不把 b=c=0 算成显著', () => {
    const a = Array.from({ length: 12 }, (_, i) => run(`c${i}`, true))
    const b = Array.from({ length: 12 }, (_, i) => run(`c${i}`, true))
    const r = compareRuns(a, b, { contract: CONTRACT })
    expect(r.mcnemar.reason).toBe('zero-variance')
    expect(r.mcnemar.p).toBeNull()
    expect(r.decision).toBe('indeterminate')
  })

  it('显著改进：McNemar 精确检验 + 最小可检出差异 + 配对差区间', () => {
    const a = Array.from({ length: 12 }, (_, i) => run(`c${i}`, i < 2))
    const b = Array.from({ length: 12 }, (_, i) => run(`c${i}`, true))
    const r = compareRuns(a, b, { contract: CONTRACT })
    expect(r.paired.bothPass).toBe(2)
    expect(r.paired.bOnly).toBe(10)
    expect(r.paired.aOnly).toBe(0)
    expect(r.mcnemar.p).toBeCloseTo(2 / 1024, 6)
    expect(r.mcnemar.significant).toBe(true)
    expect(r.sampleSufficient).toBe(true)
    expect(r.diff).toBeCloseTo(10 / 12, 6)
    expect(r.diffCI!.low).toBeGreaterThan(0)
    expect(r.decision).toBe('significant-improvement')
    expect(r.improvements).toHaveLength(10)
  })

  it('INCONCLUSIVE 单列，不当通过也不当失败', () => {
    const a = Array.from({ length: 11 }, (_, i) => run(`c${i}`, true))
    const b = Array.from({ length: 11 }, (_, i) => i === 0 ? { caseId: `c${i}`, events: events(`c${i}`, true, 1000, false) } : run(`c${i}`, true))
    const r = compareRuns(a, b, { contract: CONTRACT })
    expect(r.inconclusive).toBe(1)
    expect(r.n).toBe(10)
    expect(r.decision).toBe('indeterminate')
    expect(r.notes.join('\n')).toContain('INCONCLUSIVE')
  })

  it('排名反转 → 结论失效（§11.5 四）', () => {
    const a = [
      run('s1_1', true, 's1'), run('s1_2', true, 's1'),
      run('s2_1', true, 's2'), run('s2_2', false, 's2'),
    ]
    const b = [
      run('s1_1', false, 's1'), run('s1_2', false, 's1'),
      run('s2_1', true, 's2'), run('s2_2', true, 's2'),
    ]
    const r = compareRuns(a, b, { contract: CONTRACT })
    expect(r.order.applicable).toBe(true)
    expect(r.order.orderPreserved).toBe(false)
    expect(r.order.classification).toBe('reversal')
    expect(r.conclusionRisk).toBe('invalidated')
    expect(r.notes.join('\n')).toContain('排名反转')
  })

  it('名次不变但分差失真 + audit 上界敏感性（§11.5 三/四）', () => {
    const a = [
      ...[1, 2, 3, 4].map((i) => run(`s1_${i}`, true, 's1')),
      run('s2_1', true, 's2'), ...[2, 3, 4].map((i) => run(`s2_${i}`, false, 's2')),
    ]
    const b = [
      ...[1, 2, 3, 4].map((i) => run(`s1_${i}`, true, 's1')),
      ...[1, 2, 3].map((i) => run(`s2_${i}`, true, 's2')),
      run('s2_4', false, 's2'),
    ]
    const r = compareRuns(a, b, {
      contract: CONTRACT,
      audit: { falsePassUpper: 0.3, falseKillUpper: 0.1 },
    })
    expect(r.order.orderPreserved).toBe(true)
    expect(r.order.marginA).toBeCloseTo(0.75, 6)
    expect(r.order.marginB).toBeCloseTo(0.25, 6)
    expect(r.order.classification).toBe('margin-distorted')
    expect(r.auditSensitivity.errorUpper).toBe(0.3)
    expect(r.auditSensitivity.exceedsObservedDiff).toBe(true)
    expect(r.auditSensitivity.caveat).toContain('禁止外推')
    expect(r.conclusionRisk).toBe('risk')
  })

  it('失败聚类 + 连续指标 bootstrap + pass^k（每 case 均匀跑 k 次）', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `c${i}`)
    const a = ids.flatMap((id, i) => [
      run(id, i !== 0, undefined, 1000),
      run(id, i !== 0, undefined, 1200),
    ])
    const b = ids.flatMap((id, i) => [
      run(id, true, undefined, 900),
      run(id, i !== 0, undefined, 1100),
    ])
    const r = compareRuns(a, b, { contract: CONTRACT })
    expect(r.failureClusters.a.byCheck[0]?.checks).toEqual(['forbidden-tools'])
    expect(r.failureClusters.a.byCheck[0]?.count).toBe(1)
    expect(r.metricCI).not.toBeNull()
    expect(r.reliability).not.toBeNull()
    expect(r.reliability!.a!.k).toBe(2)
    expect(r.reliability!.a!.passAtK).toBeCloseTo(11 / 12, 6)
    expect(r.reliability!.b!.passAtK).toBeCloseTo(11 / 12, 6)
  })

  it('重复次数不一致时不硬算 pass^k，给出明确说明', () => {
    const a = [run('c1', true), run('c1', true), ...Array.from({ length: 10 }, (_, i) => run(`c${i + 2}`, true))]
    const b = Array.from({ length: 12 }, (_, i) => run(`c${i + 1}`, true))
    const r = compareRuns(a, b, { contract: CONTRACT })
    expect(r.reliability).toBeNull()
    expect(r.notes.join('\n')).toContain('pass^k 不可计算')
  })

  it('case 集合不对齐时列出缺失并只比交集', () => {
    const a = [...Array.from({ length: 10 }, (_, i) => run(`c${i}`, true)), run('onlyA', false)]
    const b = [...Array.from({ length: 10 }, (_, i) => run(`c${i}`, true)), run('onlyB', false)]
    const r = compareRuns(a, b, { contract: CONTRACT })
    expect(r.missingIds.inAOnly).toEqual(['onlyA'])
    expect(r.missingIds.inBOnly).toEqual(['onlyB'])
    expect(r.n).toBe(10)
    expect(r.notes.join('\n')).toContain('未对齐')
  })
})
