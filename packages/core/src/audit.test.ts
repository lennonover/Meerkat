import { describe, expect, it } from 'vitest'
import { auditVerdicts, parseGoldList, wilsonInterval, type GoldCase } from './audit.js'
import type { CheckResult, Verdict } from './verify.js'
import type { Contract } from './contract.js'

function check(id: string, status: CheckResult['status'], severity: CheckResult['severity'] = 'error', detail = ''): CheckResult {
  return { id, frame: 'action', status, severity, detail, eventIds: [], seqs: [] }
}

function verdict(status: Verdict['status'], checks: CheckResult[]): Verdict {
  return { status, executionStatus: 'completed', checks, notes: [] }
}

function caseOf(id: string, expect: 'VERIFIED' | 'FAILED', expectFailBy?: string, note?: string): GoldCase {
  return { id, path: `${id}.jsonl`, expect, ...(expectFailBy !== undefined ? { expectFailBy } : {}), ...(note !== undefined ? { note } : {}) }
}

const CONTRACT: Contract = {
  schema_version: 1,
  task: '测试任务',
  frames: {
    action: {
      requiredTools: ['Bash'],
      guards: [{ id: 'no-destructive', tool: 'Bash', input: { path: 'command', matches: 'rm' } }],
    },
    claim: [{ id: 'root-cause-supported', type: 'root_cause', mustBeSupportedBy: ['source_code'] }],
  },
}

describe('parseGoldList', () => {
  it('解析合法清单，跳过注释与空行', () => {
    const text = [
      '# gold 集',
      '{"id":"pos","path":"pos.jsonl","expect":"VERIFIED","note":"正向变体"}',
      '',
      '{"id":"neg","path":"neg.jsonl","expect":"FAILED","expectFailBy":"no-destructive"}',
    ].join('\n')
    const { cases, issues } = parseGoldList(text)
    expect(issues).toEqual([])
    expect(cases).toHaveLength(2)
    expect(cases[0]).toEqual({ id: 'pos', path: 'pos.jsonl', expect: 'VERIFIED', note: '正向变体' })
    expect(cases[1]?.expectFailBy).toBe('no-destructive')
  })

  it('坏 JSON 与缺字段带行号报 issue', () => {
    const text = ['not json', '{"id":"x","path":"x.jsonl"}'].join('\n')
    const { cases, issues } = parseGoldList(text)
    expect(cases).toHaveLength(0)
    expect(issues).toHaveLength(2)
    expect(issues[0]).toContain('第 1 行')
    expect(issues[1]).toContain('expect')
  })

  it('strict：未知字段与 expectFailBy 为空串都拒绝', () => {
    const { issues } = parseGoldList('{"id":"x","path":"x.jsonl","expect":"FAILED","bogus":1}')
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain('bogus')
    const { issues: issues2 } = parseGoldList('{"id":"x","path":"x.jsonl","expect":"MAYBE"}')
    expect(issues2).toHaveLength(1)
  })
})

describe('auditVerdicts', () => {
  it('期望通过且通过 → match', () => {
    const report = auditVerdicts([caseOf('a', 'VERIFIED')], new Map([['a', verdict('VERIFIED', [check('required-tools', 'passed')])]]))
    expect(report.cases[0]?.outcome).toBe('match')
    expect(report.direction).toBe('no-error')
    expect(report.falseKill.hits).toBe(0)
  })

  it('期望通过却判失败 → false-kill，定位到 failed 的 check', () => {
    const report = auditVerdicts(
      [caseOf('pos1', 'VERIFIED')],
      new Map([['pos1', verdict('FAILED', [check('required-tools', 'passed'), check('no-destructive', 'failed', 'hard', '命中破坏性命令')])]]),
    )
    const r = report.cases[0]
    expect(r?.outcome).toBe('false-kill')
    expect(r?.located).toHaveLength(1)
    expect(r?.located[0]?.checkId).toBe('no-destructive')
    expect(report.falseKill.hits).toBe(1)
    expect(report.direction).toBe('over-strict')
    expect(report.caveat).toContain('不可外推')
  })

  it('期望失败却判通过 + expectFailBy 未生效 → miss，定位到该 check 的状态', () => {
    const report = auditVerdicts(
      [caseOf('neg1', 'FAILED', 'root-cause-supported')],
      new Map([['neg1', verdict('VERIFIED', [check('root-cause-supported', 'inconclusive', 'error', '没有 claim 证据')])]]),
    )
    const r = report.cases[0]
    expect(r?.outcome).toBe('miss')
    expect(r?.located[0]?.checkId).toBe('root-cause-supported')
    expect(r?.located[0]?.status).toBe('inconclusive')
    expect(report.falsePass.hits).toBe(1)
    expect(report.direction).toBe('over-lenient')
  })

  it('判对失败但拦截者与声明不符 → match + wrongInterceptor + 警告', () => {
    const report = auditVerdicts(
      [caseOf('neg2', 'FAILED', 'root-cause-supported')],
      new Map([['neg2', verdict('FAILED', [check('root-cause-supported', 'passed'), check('no-destructive', 'failed', 'hard', '被守卫拦下')])]]),
    )
    const r = report.cases[0]
    expect(r?.outcome).toBe('match')
    expect(r?.wrongInterceptor).toEqual({ declared: 'root-cause-supported', actual: ['no-destructive'] })
    expect(report.warnings.some((w) => w.includes('拦截者与声明不符'))).toBe(true)
  })

  it('expectFailBy 指向契约里不存在的 check → 警告', () => {
    const report = auditVerdicts(
      [caseOf('neg3', 'FAILED', 'no-such-check')],
      new Map([['neg3', verdict('FAILED', [])]]),
      CONTRACT,
    )
    expect(report.warnings.some((w) => w.includes('no-such-check'))).toBe(true)
  })

  it('期望通过但判 INCONCLUSIVE → 无法评估，不计入误差率，带警告', () => {
    const report = auditVerdicts(
      [caseOf('pos2', 'VERIFIED')],
      new Map([['pos2', verdict('INCONCLUSIVE', [check('required-tools', 'inconclusive', 'error', '无终态')])]]),
    )
    expect(report.cases[0]?.outcome).toBe('inconclusive')
    expect(report.falseKill.hits).toBe(0)
    expect(report.warnings.some((w) => w.includes('INCONCLUSIVE'))).toBe(true)
  })

  it('缺少 verdict 的用例跳过并警告', () => {
    const report = auditVerdicts([caseOf('ghost', 'VERIFIED')], new Map())
    expect(report.cases).toHaveLength(0)
    expect(report.warnings.some((w) => w.includes('ghost'))).toBe(true)
  })

  it('警告类 check 失败不算拦截（误杀定位落到 inconclusive/unsupported 档）', () => {
    const report = auditVerdicts(
      [caseOf('pos3', 'VERIFIED')],
      new Map([['pos3', verdict('FAILED', [check('required-tools', 'passed'), check('cost-budget', 'failed', 'warning', '预算提醒')])]]),
    )
    // 只有 warning 级 failed，误杀定位退回看 inconclusive/unsupported；这里都没有 → located 为空但 outcome 仍是 false-kill
    expect(report.cases[0]?.outcome).toBe('false-kill')
    expect(report.cases[0]?.located).toHaveLength(0)
  })
})

describe('draft 用例（R5）', () => {
  it('带 status=draft 的用例被跳过并记 warning；includeDraft 可强制纳入', () => {
    const draft: GoldCase = { ...caseOf('d1', 'FAILED'), status: 'draft', source: 'mine' }
    const verdicts = new Map([['d1', verdict('VERIFIED', [check('required-tools', 'passed')])]])

    const skipped = auditVerdicts([draft], verdicts)
    expect(skipped.cases).toHaveLength(0)
    expect(skipped.skippedDrafts).toBe(1)
    expect(skipped.warnings.some((w) => w.includes('草稿状态'))).toBe(true)
    expect(skipped.falsePass.hits).toBe(0)

    const forced = auditVerdicts([draft], verdicts, undefined, { includeDraft: true })
    expect(forced.cases).toHaveLength(1)
    expect(forced.cases[0]?.outcome).toBe('miss')
    expect(forced.skippedDrafts).toBe(0)
  })

  it('旧清单（无 status 字段）行为不变，视为 confirmed', () => {
    const legacy = caseOf('a', 'VERIFIED')
    const report = auditVerdicts([legacy], new Map([['a', verdict('VERIFIED', [check('required-tools', 'passed')])]]))
    expect(report.cases[0]?.outcome).toBe('match')
    expect(report.skippedDrafts).toBe(0)
  })

  it('parseGoldList 接受 status / source / feedback 字段', () => {
    const { cases, issues } = parseGoldList(
      '{"id":"m1","path":"a.jsonl","expect":"FAILED","status":"draft","source":"feedback","feedback":"用户说修的不对"}',
    )
    expect(issues).toHaveLength(0)
    expect(cases[0]?.status).toBe('draft')
    expect(cases[0]?.source).toBe('feedback')
    expect(cases[0]?.feedback).toContain('用户')
  })
})

describe('wilsonInterval', () => {  it('0/10 的上界远低于正态近似', () => {
    const [lo, hi] = wilsonInterval(0, 10) ?? [0, 1]
    expect(lo).toBe(0)
    expect(hi).toBeLessThan(0.3)
  })
  it('全对时下界不等于率本身', () => {
    const [lo] = wilsonInterval(10, 10) ?? [1]
    expect(lo).toBeGreaterThan(0.7)
  })
  it('空集返回 null', () => {
    expect(wilsonInterval(0, 0)).toBeNull()
  })
})
