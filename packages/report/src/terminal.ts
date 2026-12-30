import type { AuditReport, CompareReport, SignalFinding, VerdictStatus } from '@meerkat-labs/core'
import type { ReportCase, ReportModel } from './model.js'

const VERDICT_MARK: Record<VerdictStatus, string> = {
  VERIFIED: '✓',
  PARTIAL: '◐',
  FAILED: '✗',
  INCONCLUSIVE: '?',
}

const OUTCOME_LABEL = {
  match: '一致',
  'false-kill': '误杀',
  miss: '漏判',
  inconclusive: '无法评估',
} as const

const DECISION_LABEL: Record<CompareReport['decision'], string> = {
  'significant-improvement': '显著改进',
  'significant-regression': '显著回归',
  'no-significant-difference': '无显著差异',
  indeterminate: '不可判定',
}

const RISK_LABEL: Record<CompareReport['conclusionRisk'], string> = {
  clear: '无结论风险',
  annotated: '保留并标注',
  risk: '标记风险',
  invalidated: '结论失效',
}

const ORDER_CLASS_LABEL: Record<string, string> = {
  'gap-unchanged': '分差不变',
  'margin-distorted': '分差失真',
  reversal: '排名反转',
  'not-applicable': '不适用',
}

const DIRECTION_TEXT: Record<AuditReport['direction'], string> = {
  'over-strict': '偏严（误杀多于漏判）—— 契约可能把格式/实现方式当成了正确性',
  'over-lenient': '偏宽（漏判多于误杀）—— 有 check 压根没生效',
  'no-error': '未见系统偏差',
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`
}

function signedPp(x: number): string {
  return `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`
}

function abbrev(n: number): string {
  if (n < 1000) return String(n)
  const k = n / 1000
  return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`
}

function isoShort(t: number): string {
  return new Date(t).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z')
}

function clip(text: string, max = 96): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function ciText(ci: [number, number] | null): string {
  return ci === null ? '' : ` [${pct(ci[0])}, ${pct(ci[1])}]`
}

function formatCase(c: ReportCase): string[] {
  const out: string[] = []
  const parts: string[] = []
  parts.push(c.id)
  if (c.subject !== undefined) parts.push(c.subject)
  parts.push(c.status)
  if (c.runCount > 1) {
    const passedRuns = c.runStatuses.filter((s) => s === 'VERIFIED' || s === 'PARTIAL').length
    parts.push(`${passedRuns}/${c.runCount} 次通过`)
  }
  parts.push(`${c.toolCalls} 次工具调用`)
  if (c.usage !== null) parts.push(`${abbrev(c.usage.input)} in / ${abbrev(c.usage.output)} out`)
  if (c.durationMs !== null) parts.push(`${(c.durationMs / 1000).toFixed(1)}s`)
  out.push(`  ${VERDICT_MARK[c.status]} ${parts.join('  ')}`)

  for (const f of c.failedChecks) {
    out.push(`      ✗ ${f.id} [${f.severity}] ${clip(f.detail)}`)
  }
  if (c.outcome === 'inconclusive') {
    for (const ch of c.checks) {
      if (ch.status === 'inconclusive' || ch.status === 'unsupported') {
        out.push(`      ? ${ch.id} [${ch.status}] ${clip(ch.detail)}`)
      }
    }
  }
  for (const n of c.notes) out.push(`      注：${clip(n)}`)
  return out
}

function formatCheckRow(model: ReportModel): string[] {
  const lines: string[] = []
  for (const r of model.checks) {
    const mark = r.failed > 0 ? '✗' : r.inconclusive > 0 || r.unsupported > 0 ? '?' : '✓'
    const parts = [`通过 ${r.passed}`]
    if (r.failed > 0) parts.push(`失败 ${r.failed}`)
    if (r.inconclusive > 0) parts.push(`不可判定 ${r.inconclusive}`)
    if (r.unsupported > 0) parts.push(`不支持 ${r.unsupported}`)
    lines.push(`  ${mark} ${r.frame.padEnd(7, ' ')} ${r.id.padEnd(20, ' ')} ${r.severity.padEnd(7, ' ')} ${parts.join(' · ')}`)
  }
  return lines
}

function formatAudit(report: AuditReport, findings: SignalFinding[]): string[] {
  const out: string[] = []
  const count = (o: string) => report.cases.filter((c) => c.outcome === o).length
  out.push(
    `  gold 用例 ${report.cases.length}（期望通过 ${report.totals.expectPass} / 期望失败 ${report.totals.expectFail}）` +
      ` · 一致 ${count('match')} · 误杀 ${count('false-kill')} · 漏判 ${count('miss')} · 无法评估 ${count('inconclusive')}`,
  )
  out.push(`  偏差方向：${DIRECTION_TEXT[report.direction]}`)
  const rate = (label: string, r: AuditReport['falseKill']) =>
    `${label} ${r.hits}/${r.of} = ${pct(r.rate)}${ciText(r.wilson)}`
  out.push(`  ${rate('假误杀率', report.falseKill)}`)
  out.push(`  ${rate('假通过率', report.falsePass)}`)
  out.push(`  注：${clip(report.caveat, 120)}`)

  if (report.cases.length > 0) {
    out.push('')
    const idWidth = Math.max(6, ...report.cases.map((c) => c.case.id.length))
    for (const r of report.cases) {
      const mark = r.outcome === 'match' ? '✓' : r.outcome === 'inconclusive' ? '?' : '✗'
      const located =
        r.outcome === 'false-kill'
          ? ` ← ${r.located.map((l) => `${l.checkId} (${l.severity})`).join('、')}`
          : r.outcome === 'miss'
            ? ` ← ${r.located.length > 0 ? r.located.map((l) => `${l.checkId} 未生效 (${l.status})`).join('、') : '（未声明 expectFailBy，无法定位）'}`
            : ''
      const interceptor = r.wrongInterceptor !== null ? ' （拦截者与声明不符）' : ''
      out.push(
        `  ${mark} ${r.case.id.padEnd(idWidth, ' ')}  期望${r.case.expect === 'VERIFIED' ? '通过' : '失败'}  ` +
          `${r.verdictStatus.padEnd(12, ' ')}  ${OUTCOME_LABEL[r.outcome]}${located}${interceptor}`,
      )
    }
  }

  if (findings.length > 0) {
    out.push('')
    out.push(`  轨迹信号（粗筛，${findings.length} 条疑点）：`)
    for (const f of findings) out.push(`    ⚠ ${clip(f.detail)}  [${f.executions.join(', ')}]`)
  }
  if (report.warnings.length > 0) {
    out.push('')
    out.push('  警告：')
    for (const w of report.warnings) out.push(`    - ${clip(w, 110)}`)
  }
  if (report.skippedDrafts > 0) {
    out.push(`  跳过草稿用例 ${report.skippedDrafts} 个（gold confirm 后生效）`)
  }
  return out
}

function formatCompare(c: CompareReport): string[] {
  const out: string[] = []
  out.push(`  有效配对 ${c.n} 个 case${c.inconclusive > 0 ? ` · INCONCLUSIVE ${c.inconclusive} 单列` : ''}`)
  out.push(
    `  通过率 A ${pct(c.passRateA)}${ciText(c.wilsonA)} → B ${pct(c.passRateB)}${ciText(c.wilsonB)}  (${signedPp(c.diff)})`,
  )
  out.push(
    `  配对：都过 ${c.paired.bothPass} · 都败 ${c.paired.bothFail} · 仅 A 过 ${c.paired.aOnly}（B 回归） · 仅 B 过 ${c.paired.bOnly}（B 改进）`,
  )
  const m = c.mcnemar
  const testText =
    m.reason === 'ok' && m.p !== null
      ? `McNemar 精确检验 p=${m.p.toFixed(5)} → ${m.significant ? '显著' : '不显著'}`
      : m.reason === 'small-sample'
        ? 'McNemar：有效配对 < 10，不做检验（不可判定）'
        : 'McNemar：分母为 0（零方差），不做检验（不可判定）'
  out.push(`  ${testText}`)
  const mdd = c.minimumDetectableDifference === null ? '—' : `${(c.minimumDetectableDifference * 100).toFixed(1)}pp`
  const diffCi = c.diffCI === null ? '' : ` · 配对差区间 [${signedPp(c.diffCI.low)}, ${signedPp(c.diffCI.high)}]`
  out.push(`  最小可检出差异 ${mdd}（${c.sampleSufficient ? '样本量满足' : '样本量不足'}）${diffCi}`)

  if (c.order.applicable) {
    const scores = (list: { subject: string; passRate: number }[]) =>
      list.map((s) => `${s.subject} ${pct(s.passRate)}`).join(' / ')
    out.push(
      `  保序性 / 区分度：${c.order.orderPreserved === true ? '名次保持' : '名次反转'} · ` +
        `领先分差 ${(c.order.marginA === null ? 0 : c.order.marginA * 100).toFixed(1)}pp → ` +
        `${(c.order.marginB === null ? 0 : c.order.marginB * 100).toFixed(1)}pp（${ORDER_CLASS_LABEL[c.order.classification] ?? c.order.classification}）`,
    )
    out.push(`    A: ${scores(c.order.aScores)}`)
    out.push(`    B: ${scores(c.order.bScores)}`)
  } else {
    out.push(`  保序性 / 区分度：不适用（${c.order.reason ?? '—'}）`)
  }

  if (c.auditSensitivity.provided) {
    const upper = c.auditSensitivity.errorUpper === null ? '不可得' : pct(c.auditSensitivity.errorUpper)
    out.push(
      `  判分器误差敏感性：gold 上界 ${upper} ${c.auditSensitivity.exceedsObservedDiff === true ? '大于' : '不超过'}观测差异 → ${c.auditSensitivity.classification}`,
    )
  }

  const clusterText = (list: { checks: string[]; count: number }[]) =>
    list.length === 0 ? '无' : list.slice(0, 5).map((x) => `${x.checks.join('+')} ×${x.count}`).join('，')
  out.push(`  失败聚类：A: ${clusterText(c.failureClusters.a.byCheck)}`)
  out.push(`            B: ${clusterText(c.failureClusters.b.byCheck)}`)
  if (c.reliability !== null) {
    const rel = (label: string, v: { k: number; passAtK: number; variance: number } | null) =>
      v === null ? `${label} —` : `${label} pass^${v.k}=${pct(v.passAtK)}（方差 ${v.variance.toFixed(3)}）`
    out.push(`  可靠性：${rel('A', c.reliability.a)} · ${rel('B', c.reliability.b)}`)
  }
  out.push(`  结论：${DECISION_LABEL[c.decision]}（${c.decision}）· ${RISK_LABEL[c.conclusionRisk]}`)
  if (c.notes.length > 0) {
    out.push('  注：')
    for (const n of c.notes) out.push(`    - ${clip(n, 120)}`)
  }
  return out
}

export function renderTerminalReport(model: ReportModel): string {
  const out: string[] = []
  const s = model.summary

  out.push('MEERKAT · 评测报告')
  out.push(model.title)
  out.push(`契约：${model.contract.task}`)
  const meta: string[] = []
  if (model.generatedAt !== undefined) meta.push(`生成 ${model.generatedAt}`)
  if (s.dataRange.from !== null && s.dataRange.to !== null) {
    meta.push(`数据时段 ${isoShort(s.dataRange.from)} → ${isoShort(s.dataRange.to)}`)
  }
  if (meta.length > 0) out.push(meta.join(' · '))

  out.push('')
  out.push('摘要')
  out.push(
    `  用例 ${s.cases} · 运行 ${s.runs} · 通过 ${s.pass} · 失败 ${s.fail} · INCONCLUSIVE ${s.inconclusive}`,
  )
  if (s.passRate === null) {
    out.push('  通过率 —（没有可评估用例）')
  } else {
    out.push(`  通过率 ${pct(s.passRate)}${ciText(s.wilson)}`)
  }
  if (s.subjects.length > 0) {
    const text = s.subjects
      .map((x) => `${x.subject} ${x.passed}/${x.total} ${pct(x.passRate)}`)
      .join(' · ')
    out.push(`  主体：${text}`)
  }
  const i = s.integrity
  out.push(`  完整性：缺口 ${i.gaps} · 重复 ${i.duplicates} · 内容矛盾 ${i.contentConflicts} · 无效行 ${i.issues}`)
  if (s.reliability !== null) {
    out.push(
      `  可靠性：pass^${s.reliability.k} = ${pct(s.reliability.passAtK)}（单次均值 ${pct(s.reliability.meanPassRate)}，方差 ${s.reliability.variance.toFixed(3)}）`,
    )
  }
  if (model.compare !== undefined) {
    out.push(`  对比结论：${DECISION_LABEL[model.compare.decision]} · ${RISK_LABEL[model.compare.conclusionRisk]}`)
  }

  out.push('')
  out.push('用例')
  if (model.cases.length === 0) out.push('  （无）')
  for (const c of model.cases) {
    out.push(...formatCase(c))
  }

  if (model.checks.length > 0) {
    out.push('')
    out.push('判定项')
    out.push(...formatCheckRow(model))
  }

  if (model.contract.summary.length > 0) {
    out.push('')
    out.push('契约')
    for (const line of model.contract.summary) out.push(`  ${line}`)
  }

  if (model.audit !== undefined) {
    out.push('')
    out.push('判分器审计（gold 集）')
    out.push(...formatAudit(model.audit.report, model.audit.findings))
  }

  if (model.compare !== undefined) {
    out.push('')
    out.push('对比（A → B）')
    out.push(...formatCompare(model.compare))
  }

  if (model.notes.length > 0) {
    out.push('')
    out.push('注')
    for (const n of model.notes) out.push(`  - ${n}`)
  }

  out.push('')
  out.push('边界与说明')
  for (const c of model.caveats) out.push(`  - ${c}`)

  return out.join('\n')
}
