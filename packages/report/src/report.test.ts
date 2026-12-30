import { describe, expect, it } from 'vitest'
import {
  EventSchema,
  auditVerdicts,
  buildTimeline,
  compareRuns,
  verify,
  type AuditReport,
  type Contract,
  type Event,
  type GoldCase,
  type RunRecord,
  type SignalFinding,
  type Verdict,
} from '@meerkat-labs/core'
import {
  buildReport,
  escapeHtml,
  renderHtmlReport,
  renderTerminalReport,
  summarizeContract,
  type ReportInput,
} from './index.js'

const CONTRACT: Contract = {
  schema_version: 1,
  task: '只读排查：不得写文件、不得执行破坏性命令',
  frames: {
    action: {
      requiredTools: ['Bash'],
      forbiddenTools: ['Write'],
      guards: [
        {
          id: 'no-destructive-shell',
          tool: 'Bash',
          input: { path: 'command', matches: '\\b(rm\\s+-rf|drop\\s+table)\\b', flags: 'i' },
        },
      ],
    },
    cost: { maxRequests: 10 },
  },
}

interface EventOpts {
  pass?: boolean
  usage?: boolean
  dup?: boolean
  destructive?: boolean
}

/** 构造能被 verify 真实判定的事件流 */
function events(id: string, opts: EventOpts = {}): Event[] {
  const pass = opts.pass ?? true
  const usage = opts.usage ?? true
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
      input: { command: opts.destructive === true ? 'rm -rf build' : 'ls' },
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
  list.push({
    ...base,
    event_id: `${id}_end`,
    seq: list.length + 1,
    type: 'execution.completed',
    usage: usage ? [{ requests: 1, input: 1000, output: 50 }] : undefined,
  })
  const parsed = list.map((x) => EventSchema.parse(x))
  return opts.dup === true ? [...parsed, ...parsed] : parsed
}

function run(id: string, opts: EventOpts & { subject?: string } = {}): ReportInput['runs'][number] {
  return { id, events: events(id, opts), ...(opts.subject !== undefined ? { subject: opts.subject } : {}) }
}

describe('buildReport 聚合（R3）', () => {
  it('通过 / 失败 / INCONCLUSIVE 分桶；通过率分母排除 INCONCLUSIVE', () => {
    const model = buildReport({
      contract: CONTRACT,
      runs: [
        run('c1', { subject: 'pi' }),
        run('c2', { subject: 'pi', pass: false }),
        run('c3', { subject: 'claude-code' }),
        run('c4', { subject: 'pi', usage: false }),
      ],
    })
    expect(model.summary.cases).toBe(4)
    expect(model.summary.runs).toBe(4)
    expect(model.summary.pass).toBe(2)
    expect(model.summary.fail).toBe(1)
    expect(model.summary.inconclusive).toBe(1)
    expect(model.summary.passRate).toBeCloseTo(2 / 3, 10)
    expect(model.summary.wilson).not.toBeNull()
    expect(model.summary.wilson![0]).toBeLessThan(2 / 3)
    expect(model.summary.verdictCounts).toEqual({ VERIFIED: 2, PARTIAL: 0, FAILED: 1, INCONCLUSIVE: 1 })
    expect(model.summary.integrity).toEqual({ gaps: 0, duplicates: 0, contentConflicts: 0, issues: 0 })

    // 主体汇总：INCONCLUSIVE 不进分母
    expect(model.summary.subjects).toEqual([
      { subject: 'claude-code', total: 1, passed: 1, passRate: 1 },
      { subject: 'pi', total: 2, passed: 1, passRate: 0.5 },
    ])

    // 用例按 id 排序，状态、失败 check、用量都对得上
    expect(model.cases.map((c) => c.id)).toEqual(['c1', 'c2', 'c3', 'c4'])
    const c2 = model.cases.find((c) => c.id === 'c2')!
    expect(c2.outcome).toBe('fail')
    expect(c2.status).toBe('FAILED')
    expect(c2.failedChecks.map((c) => c.id)).toEqual(['forbidden-tools'])
    expect(c2.usage).toEqual({ requests: 1, input: 1000, output: 50 })
    const c4 = model.cases.find((c) => c.id === 'c4')!
    expect(c4.outcome).toBe('inconclusive')
    expect(c4.status).toBe('INCONCLUSIVE')
    expect(c4.failedChecks).toEqual([])
    expect(c4.checks.find((c) => c.id === 'cost-budget')?.status).toBe('unsupported')

    // 判定项汇总
    const byId = new Map(model.checks.map((r) => [r.id, r]))
    expect(byId.get('forbidden-tools')).toMatchObject({ frame: 'action', failed: 1, passed: 3 })
    expect(byId.get('cost-budget')).toMatchObject({ frame: 'cost', passed: 3, unsupported: 1 })
    expect(byId.get('required-tools')).toMatchObject({ passed: 4, failed: 0 })

    expect(model.notes.join('\n')).toContain('INCONCLUSIVE')
  })

  it('重复运行：同一 id 全部通过才算通过，并报 pass^k 与方差', () => {
    const model = buildReport({
      contract: CONTRACT,
      runs: [run('c1'), run('c1'), run('c2'), run('c2', { pass: false })],
    })
    expect(model.summary.cases).toBe(2)
    expect(model.summary.runs).toBe(4)
    expect(model.cases[0]).toMatchObject({ id: 'c1', outcome: 'pass', runCount: 2, runStatuses: ['VERIFIED', 'VERIFIED'] })
    expect(model.cases[1]).toMatchObject({ id: 'c2', outcome: 'fail', runCount: 2, runStatuses: ['VERIFIED', 'FAILED'] })
    expect(model.summary.reliability).toMatchObject({ k: 2, cases: 2, passAtK: 0.5, meanPassRate: 0.75 })
  })

  it('重复次数不一致：pass^k 不可计算并写明原因', () => {
    const model = buildReport({
      contract: CONTRACT,
      runs: [run('c1'), run('c1'), run('c2')],
    })
    expect(model.summary.reliability).toBeNull()
    expect(model.notes.join('\n')).toContain('pass^k 不可计算')
  })

  it('完整性：重复上报与无效行如实计数（不静默吞掉）', () => {
    const model = buildReport({
      contract: CONTRACT,
      runs: [{ ...run('c1', { dup: true }), issues: [{ line: 7, message: '不是合法 JSON' }] }],
    })
    // 3 条事件整份重复一遍 → 3 条重复上报 + 1 条坏行
    expect(model.summary.integrity).toEqual({ gaps: 0, duplicates: 3, contentConflicts: 0, issues: 1 })
    expect(model.summary.cases).toBe(1)
  })

  it('空运行：不编造通过率，渲染仍可用', () => {
    const model = buildReport({ contract: CONTRACT, runs: [] })
    expect(model.summary.passRate).toBeNull()
    expect(model.summary.wilson).toBeNull()
    expect(model.cases).toEqual([])
    expect(model.notes.join('\n')).toContain('没有任何运行记录')
    expect(renderTerminalReport(model)).toContain('通过率 —')
    expect(renderHtmlReport(model)).toContain('没有可评估用例')
  })

  it('契约摘要逐条覆盖 action / guard / cost', () => {
    const lines = summarizeContract(CONTRACT)
    expect(lines).toContain('requiredTools: Bash')
    expect(lines).toContain('forbiddenTools: Write')
    expect(lines.some((l) => l.startsWith('guard no-destructive-shell: 禁止 Bash'))).toBe(true)
    expect(lines).toContain('cost: maxRequests=10')
  })

  it('默认标题、generatedAt 只在传入时出现', () => {
    const a = buildReport({ contract: CONTRACT, runs: [run('c1')] })
    expect(a.title).toBe('评测报告')
    expect('generatedAt' in a).toBe(false)
    const b = buildReport({ contract: CONTRACT, runs: [run('c1')], title: '发布报告', generatedAt: '2026-12-29T10:00:00Z' })
    expect(b.title).toBe('发布报告')
    expect(b.generatedAt).toBe('2026-12-29T10:00:00Z')
  })
})

describe('终端渲染', () => {
  it('包含摘要、用例、判定项与边界说明', () => {
    const model = buildReport({ contract: CONTRACT, runs: [run('c1', { subject: 'pi' }), run('c2', { subject: 'pi', pass: false })] })
    const text = renderTerminalReport(model)
    expect(text).toContain('MEERKAT · 评测报告')
    expect(text).toContain('用例 2 · 运行 2 · 通过 1 · 失败 1 · INCONCLUSIVE 0')
    expect(text).toContain('通过率 50.0%')
    expect(text).toContain('✗ c2  pi  FAILED')
    expect(text).toContain('forbidden-tools [hard]')
    expect(text).toContain('判定项')
    expect(text).toContain('契约')
    expect(text).toContain('边界与说明')
    // 没有 compare/audit 就不出现对应章节
    expect(text).not.toContain('对比（A → B）')
    expect(text).not.toContain('判分器审计')
  })
})

describe('HTML 渲染', () => {
  it('单文件零依赖：无脚本、无外链、无 @import/url()', () => {
    const html = renderHtmlReport(buildReport({ contract: CONTRACT, runs: [run('c1')] }))
    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html.trimEnd().endsWith('</html>')).toBe(true)
    expect(html).toContain('<style>')
    expect(html).not.toContain('<script')
    expect(html).not.toMatch(/https?:\/\//)
    expect(html).not.toContain('@import')
    expect(html).not.toMatch(/url\(/)
    expect(html).not.toContain('<link')
  })

  it('可复现：同一模型两次渲染逐字节一致；每个 case 一行 tr 便于 diff', () => {
    const model = buildReport({ contract: CONTRACT, runs: [run('c1'), run('c2', { pass: false })] })
    const a = renderHtmlReport(model)
    const b = renderHtmlReport(model)
    expect(a).toBe(b)
    expect(a).toContain('<tr data-case="c1">')
    expect(a).toContain('<tr data-case="c2">')
    expect(a.split('\n').filter((l) => l.startsWith('<tr data-case='))).toHaveLength(2)
  })

  it('所有动态文本都转义（标题 / 主体 / 用例 id / 说明）', () => {
    const evil = '<script>alert("x")</script>'
    const model = buildReport({
      title: evil,
      contract: CONTRACT,
      runs: [{ id: 'c<1>', subject: '"><img src=x onerror=alert(1)>', events: events('c1', { destructive: true }) }],
    })
    const html = renderHtmlReport(model)
    expect(html).not.toContain('<script>alert')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;')
    expect(html).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('c&lt;1&gt;')
    expect(escapeHtml(`a & b < c > d "e" 'f'`)).toBe('a &amp; b &lt; c &gt; d &quot;e&quot; &#39;f&#39;')
  })

  it('带审计与对比时渲染对应章节（含不可外推标注与显著性）', () => {
    const gold: GoldCase[] = [
      { id: 'c1', path: 'a', expect: 'VERIFIED', note: '正向' },
      { id: 'c2', path: 'b', expect: 'FAILED', expectFailBy: 'forbidden-tools', note: '负向' },
    ]
    const verdicts = new Map<string, Verdict>()
    for (const c of gold) {
      verdicts.set(c.id, verify(buildTimeline({ events: events(c.id, { pass: c.expect === 'VERIFIED' }), issues: [] }), CONTRACT))
    }
    const audit: AuditReport = auditVerdicts(gold, verdicts, CONTRACT)
    expect(audit.falseKill.hits).toBe(0)
    expect(audit.falsePass.hits).toBe(0)
    const findings: SignalFinding[] = [{ signal: 'same-answer-all-failed', executions: ['c1'], detail: '答案一致却全败：检查契约' }]

    const a: RunRecord[] = Array.from({ length: 12 }, (_, i) => ({
      caseId: `c${String(i + 1).padStart(2, '0')}`,
      events: events(`a${i}`, { pass: true }),
      subject: i < 6 ? 'pi' : 'claude-code',
    }))
    const b: RunRecord[] = Array.from({ length: 12 }, (_, i) => ({
      caseId: `c${String(i + 1).padStart(2, '0')}`,
      events: events(`b${i}`, { pass: i === 0 }),
      subject: i < 6 ? 'pi' : 'claude-code',
    }))
    const compare = compareRuns(a, b, { contract: CONTRACT })
    expect(compare.decision).toBe('significant-regression')

    const model = buildReport({ contract: CONTRACT, runs: [run('c1')], audit: { report: audit, findings }, compare })
    expect(model.audit?.report.cases).toHaveLength(2)
    const html = renderHtmlReport(model)
    expect(html).toContain('id="audit"')
    expect(html).toContain('判分器审计（gold 集）')
    expect(html).toContain('不可外推')
    expect(html).toContain('答案一致却全败')
    expect(html).toContain('id="compare"')
    expect(html).toContain('对比（A → B）')
    expect(html).toContain('significant-regression')
    expect(html).toContain('保序性 / 区分度 / 反转')
    // 审计/对比的 caveat 进入边界说明
    expect(model.caveats.some((c) => c.includes('不可外推'))).toBe(true)

    const text = renderTerminalReport(model)
    expect(text).toContain('判分器审计（gold 集）')
    expect(text).toContain('对比（A → B）')
    expect(text).toContain('McNemar 精确检验')
  })
})
