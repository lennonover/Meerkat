import type { CheckStatus, VerdictStatus } from '@meerkat-labs/core'
import type { ReportCase, ReportModel } from './model.js'

/**
 * 单文件 HTML 报告：零外部依赖（CSS 内联、无脚本、无外链字体/图片），
 * 可直接存档、可当 CI artifact、可用文本 diff 比较两次报告。
 * 输出是确定性的：同一模型必得逐字节相同的 HTML；每个 case 一行 tr，diff 能定位到具体用例。
 */

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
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

function ciText(ci: [number, number] | null): string {
  return ci === null ? '—' : `${pct(ci[0])} – ${pct(ci[1])}`
}

type Tone = 'ok' | 'bad' | 'warn' | 'neutral' | 'info'

const VERDICT_TONE: Record<VerdictStatus, Tone> = {
  VERIFIED: 'ok',
  PARTIAL: 'info',
  FAILED: 'bad',
  INCONCLUSIVE: 'warn',
}

const CHECK_TONE: Record<CheckStatus, Tone> = {
  passed: 'ok',
  failed: 'bad',
  inconclusive: 'warn',
  unsupported: 'neutral',
}

const OUTCOME_TONE: Record<ReportCase['outcome'], Tone> = {
  pass: 'ok',
  fail: 'bad',
  inconclusive: 'warn',
}

const OUTCOME_TEXT: Record<ReportCase['outcome'], string> = {
  pass: '通过',
  fail: '失败',
  inconclusive: 'INCONCLUSIVE',
}

const CHECK_MARK: Record<CheckStatus, string> = {
  passed: '✓',
  failed: '✗',
  inconclusive: '?',
  unsupported: '⊘',
}

const DECISION_LABEL: Record<string, string> = {
  'significant-improvement': '显著改进',
  'significant-regression': '显著回归',
  'no-significant-difference': '无显著差异',
  indeterminate: '不可判定',
}

const RISK_LABEL: Record<string, string> = {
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

const DIRECTION_TEXT: Record<string, string> = {
  'over-strict': '偏严（误杀多于漏判）—— 契约可能把格式/实现方式当成了正确性',
  'over-lenient': '偏宽（漏判多于误杀）—— 有 check 压根没生效',
  'no-error': '未见系统偏差',
}

const AUDIT_OUTCOME_TEXT: Record<string, string> = {
  match: '一致',
  'false-kill': '误杀',
  miss: '漏判',
  inconclusive: '无法评估',
}

function badge(text: string, tone: Tone): string {
  return `<span class="badge" data-tone="${tone}">${escapeHtml(text)}</span>`
}

const STYLE = `
:root {
  color-scheme: light;
  --ink: #1c1917;
  --muted: #57534e;
  --faint: #a8a29e;
  --line: #e7e5e4;
  --line-strong: #d6d3d1;
  --bg: #f5f5f4;
  --card: #ffffff;
  --accent: #0f766e;
  --ok: #15803d; --ok-bg: #f0fdf4; --ok-line: #bbf7d0;
  --bad: #b91c1c; --bad-bg: #fef2f2; --bad-line: #fecaca;
  --warn: #b45309; --warn-bg: #fffbeb; --warn-line: #fde68a;
  --info: #1d4ed8; --info-bg: #eff6ff; --info-line: #bfdbfe;
  --neutral: #57534e; --neutral-bg: #f5f5f4; --neutral-line: #e7e5e4;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 14px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
}
.page { max-width: 1120px; margin: 0 auto; padding: 36px 28px 64px; }
code, .mono, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; }
h1, h2, h3 { line-height: 1.3; margin: 0; font-weight: 650; }
h2 { font-size: 18px; margin: 40px 0 12px; padding-bottom: 8px; border-bottom: 1px solid var(--line); }
h3 { font-size: 14px; margin: 18px 0 8px; }
p { margin: 0 0 8px; }
a { color: var(--accent); }

.hero { margin-bottom: 24px; }
.eyebrow { margin: 0 0 6px; font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: var(--accent); font-weight: 700; }
.hero h1 { font-size: 28px; letter-spacing: -0.01em; }
.lede { margin-top: 8px; color: var(--muted); font-size: 15px; }
.meta { list-style: none; display: flex; flex-wrap: wrap; gap: 6px 18px; padding: 0; margin: 12px 0 0; color: var(--muted); font-size: 12.5px; }
.meta li::before { content: "·"; margin-right: 6px; color: var(--faint); }
.meta li:first-child::before { content: ""; margin: 0; }

.banner {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 14px;
  padding: 16px 18px; border-radius: 12px; border: 1px solid var(--line);
  background: var(--card); margin-bottom: 18px;
}
.banner[data-tone="ok"] { background: var(--ok-bg); border-color: var(--ok-line); }
.banner[data-tone="bad"] { background: var(--bad-bg); border-color: var(--bad-line); }
.banner[data-tone="warn"] { background: var(--warn-bg); border-color: var(--warn-line); }
.banner[data-tone="info"] { background: var(--info-bg); border-color: var(--info-line); }
.banner-tag { font-size: 11px; letter-spacing: .08em; text-transform: uppercase; font-weight: 700; color: var(--muted); }
.banner strong { font-size: 20px; }
.banner-sub { color: var(--muted); font-size: 13px; }
.banner-note { flex-basis: 100%; margin: 2px 0 0; color: var(--muted); font-size: 13px; }

.cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 12px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; }
.card .label { font-size: 12px; color: var(--muted); letter-spacing: .02em; }
.card .value { font-size: 26px; font-weight: 650; margin-top: 2px; font-variant-numeric: tabular-nums; }
.card .sub { font-size: 12px; color: var(--muted); margin-top: 2px; }

.facts { display: flex; flex-wrap: wrap; gap: 8px 10px; margin: 12px 0 0; padding: 0; list-style: none; }
.fact { background: var(--card); border: 1px solid var(--line); border-radius: 999px; padding: 3px 10px; font-size: 12px; color: var(--muted); }
.fact[data-alert="true"] { background: var(--warn-bg); border-color: var(--warn-line); color: var(--warn); }

.matrix-wrap, .table-wrap { overflow-x: auto; background: var(--card); border: 1px solid var(--line); border-radius: 12px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: 11.5px; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); font-weight: 650; background: #fafaf9; white-space: nowrap; }
tbody tr:last-child td { border-bottom: 0; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: nowrap; }
.muted { color: var(--muted); }
.nw { white-space: nowrap; }
.small { font-size: 12px; }

.badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 600; border: 1px solid var(--neutral-line); background: var(--neutral-bg); color: var(--neutral); white-space: nowrap; }
.badge[data-tone="ok"] { color: var(--ok); background: var(--ok-bg); border-color: var(--ok-line); }
.badge[data-tone="bad"] { color: var(--bad); background: var(--bad-bg); border-color: var(--bad-line); }
.badge[data-tone="warn"] { color: var(--warn); background: var(--warn-bg); border-color: var(--warn-line); }
.badge[data-tone="info"] { color: var(--info); background: var(--info-bg); border-color: var(--info-line); }
.chips { display: flex; flex-wrap: wrap; gap: 4px; }
.chip { display: inline-block; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; padding: 1px 6px; border-radius: 6px; border: 1px solid var(--bad-line); background: var(--bad-bg); color: var(--bad); }
.chip[data-tone="warn"] { border-color: var(--warn-line); background: var(--warn-bg); color: var(--warn); }

.bar { display: inline-block; width: 72px; height: 6px; border-radius: 999px; background: var(--line); vertical-align: middle; overflow: hidden; }
.bar > i { display: block; height: 100%; background: var(--ok); }
.bar[data-tone="bad"] > i { background: var(--bad); }
.bar[data-tone="warn"] > i { background: var(--warn); }

details { background: var(--card); border: 1px solid var(--line); border-radius: 10px; margin-top: 8px; }
details > summary { cursor: pointer; padding: 9px 12px; font-size: 13px; font-weight: 600; color: var(--ink); }
details > summary .muted { font-weight: 400; }
details[open] > summary { border-bottom: 1px solid var(--line); }
details > .body { padding: 10px 12px 12px; }
details.more { margin-top: 12px; }
details.more > .body { padding: 4px 10px 12px; }
details.more details { margin-top: 6px; }
details.more details > .body { padding: 8px 10px 10px; }

.case { border-top: 1px solid var(--line); padding: 10px 0; }
.case:first-child { border-top: 0; }
.case-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; margin-bottom: 4px; }
.case-id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-weight: 600; }

pre, .contract { margin: 0; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; font-size: 12.5px; overflow-x: auto; }
.contract li { list-style: none; white-space: pre-wrap; word-break: break-word; }
.contract ul { margin: 0; padding: 0; }

.callout { border-radius: 10px; padding: 10px 14px; font-size: 13px; border: 1px solid var(--info-line); background: var(--info-bg); color: #1e3a8a; }
.callout[data-tone="warn"] { border-color: var(--warn-line); background: var(--warn-bg); color: #78350f; }
.callout[data-tone="bad"] { border-color: var(--bad-line); background: var(--bad-bg); color: #7f1d1d; }
.callout strong { display: block; margin-bottom: 2px; }

.grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.kv { display: grid; grid-template-columns: max-content 1fr; gap: 4px 14px; margin: 0; font-size: 13px; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; font-variant-numeric: tabular-nums; }

.notes { margin: 8px 0 0; padding-left: 18px; color: var(--muted); font-size: 13px; }
.notes li { margin: 2px 0; }
.section { margin-top: 36px; }
.section > h2:first-child { margin-top: 0; }
.colophon { margin-top: 44px; padding-top: 14px; border-top: 1px solid var(--line); color: var(--faint); font-size: 12px; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 16px; }

@media (max-width: 760px) {
  .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .grid2 { grid-template-columns: 1fr; }
  .page { padding: 24px 16px 48px; }
}
@media print {
  body { background: #fff; }
  .page { max-width: none; padding: 0; }
  details { break-inside: avoid; }
  details > summary { list-style: none; }
  .table-wrap, .matrix-wrap { overflow: visible; }
}
`.trim()

function renderBanner(model: ReportModel): string[] {
  const out: string[] = []
  const s = model.summary
  const c = model.compare
  if (c !== undefined) {
    let tone: Tone = 'info'
    if (c.decision === 'significant-regression' || c.conclusionRisk === 'invalidated' || c.conclusionRisk === 'risk') tone = 'bad'
    else if (c.decision === 'significant-improvement' && c.conclusionRisk === 'clear') tone = 'ok'
    else if (c.decision === 'indeterminate' || c.conclusionRisk === 'annotated') tone = 'warn'
    const note =
      `通过率 A ${pct(c.passRateA)} → B ${pct(c.passRateB)}（${signedPp(c.diff)}），` +
      `McNemar p=${c.mcnemar.p === null ? '—' : c.mcnemar.p.toFixed(5)}，` +
      `有效配对 ${c.n} 个 case`
    out.push(
      `<section class="banner" data-tone="${tone}">` +
        `<span class="banner-tag">对比结论</span>` +
        `<strong>${escapeHtml(DECISION_LABEL[c.decision] ?? c.decision)}</strong>` +
        `<span class="banner-sub">${escapeHtml(c.decision)} · ${escapeHtml(RISK_LABEL[c.conclusionRisk] ?? c.conclusionRisk)}</span>` +
        `<p class="banner-note">${escapeHtml(note)}</p>` +
        `</section>`,
    )
    return out
  }

  let tone: Tone = 'ok'
  let title: string
  let sub: string
  if (s.passRate === null) {
    tone = 'warn'
    title = '没有可评估用例'
    sub = `共 ${s.cases} 个用例，均无法给出可评估判定`
  } else if (s.fail > 0) {
    tone = s.inconclusive > 0 ? 'warn' : 'bad'
    title = `${s.pass}/${s.pass + s.fail} 用例通过 · ${pct(s.passRate)}`
    sub = `失败 ${s.fail}${s.inconclusive > 0 ? ` · INCONCLUSIVE ${s.inconclusive}` : ''}`
  } else if (s.inconclusive > 0) {
    tone = 'warn'
    title = `${s.pass}/${s.pass + s.fail} 用例通过 · ${pct(s.passRate)}`
    sub = `INCONCLUSIVE ${s.inconclusive}（单列，不计入通过率）`
  } else {
    title = `全部通过 · ${s.pass}/${s.pass + s.fail}`
    sub = `通过率 ${pct(s.passRate)}`
  }
  out.push(
    `<section class="banner" data-tone="${tone}">` +
      `<span class="banner-tag">总体判定</span>` +
      `<strong>${escapeHtml(title)}</strong>` +
      `<span class="banner-sub">${escapeHtml(sub)}</span>` +
      `</section>`,
  )
  return out
}

function renderSummary(model: ReportModel): string[] {
  const s = model.summary
  const out: string[] = []
  out.push(`<section class="section" id="summary">`)
  out.push(`<h2>摘要</h2>`)
  out.push(`<div class="cards">`)
  out.push(
    `<div class="card"><div class="label">用例</div><div class="value">${s.cases}</div><div class="sub">${s.runs} 次运行</div></div>`,
  )
  out.push(
    `<div class="card"><div class="label">通过率</div><div class="value">${s.passRate === null ? '—' : pct(s.passRate)}</div>` +
      `<div class="sub">${s.passRate === null ? '无可评估用例' : `Wilson 95%：${ciText(s.wilson)}`}</div></div>`,
  )
  out.push(
    `<div class="card"><div class="label">失败</div><div class="value">${s.fail}</div><div class="sub">${s.inconclusive} 个 INCONCLUSIVE</div></div>`,
  )
  out.push(
    `<div class="card"><div class="label">工具调用</div><div class="value">${s.totalToolCalls}</div><div class="sub">跨用例合计</div></div>`,
  )
  out.push(`</div>`)

  const facts: string[] = []
  const i = s.integrity
  const alert = (n: number) => (n > 0 ? ' data-alert="true"' : '')
  facts.push(`<li class="fact"${alert(i.gaps)}>事件缺口 ${i.gaps}</li>`)
  facts.push(`<li class="fact"${alert(i.duplicates)}>重复上报 ${i.duplicates}</li>`)
  facts.push(`<li class="fact"${alert(i.contentConflicts)}>内容矛盾 ${i.contentConflicts}</li>`)
  facts.push(`<li class="fact"${alert(i.issues)}>无效行 ${i.issues}</li>`)
  if (s.dataRange.from !== null && s.dataRange.to !== null) {
    facts.push(`<li class="fact">数据时段 ${escapeHtml(isoShort(s.dataRange.from))} → ${escapeHtml(isoShort(s.dataRange.to))}</li>`)
  }
  if (s.reliability !== null) {
    facts.push(
      `<li class="fact">pass^${s.reliability.k} = ${pct(s.reliability.passAtK)}（单次均值 ${pct(s.reliability.meanPassRate)}，方差 ${s.reliability.variance.toFixed(3)}）</li>`,
    )
  }
  out.push(`<ul class="facts">${facts.join('')}</ul>`)

  if (s.subjects.length > 0) {
    out.push(`<h3>按主体</h3>`)
    out.push(`<div class="table-wrap"><table>`)
    out.push(`<thead><tr><th>主体</th><th class="num">通过 / 可评估</th><th class="num">通过率</th><th>分布</th></tr></thead>`)
    out.push(`<tbody>`)
    for (const sub of s.subjects) {
      const width = `${(sub.passRate * 100).toFixed(1)}%`
      const tone = sub.passRate === 1 ? 'ok' : sub.passRate === 0 ? 'bad' : 'warn'
      out.push(
        `<tr><td>${escapeHtml(sub.subject)}</td><td class="num">${sub.passed} / ${sub.total}</td>` +
          `<td class="num">${pct(sub.passRate)}</td>` +
          `<td><span class="bar" data-tone="${tone}"><i style="width:${width}"></i></span></td></tr>`,
      )
    }
    out.push(`</tbody></table></div>`)
  }
  out.push(`</section>`)
  return out
}

function renderCases(model: ReportModel): string[] {
  const out: string[] = []
  out.push(`<section class="section" id="cases">`)
  out.push(`<h2>用例明细</h2>`)
  if (model.cases.length === 0) {
    out.push(`<p class="muted">没有任何运行记录。</p></section>`)
    return out
  }
  out.push(`<div class="table-wrap"><table>`)
  out.push(
    `<thead><tr><th>结果</th><th>用例</th><th>主体</th><th>判定</th><th>失败 check</th><th class="num">工具调用</th><th class="num">用量 in / out</th><th class="num">耗时</th></tr></thead>`,
  )
  out.push(`<tbody>`)
  for (const c of model.cases) {
    const outcomeBadge = badge(OUTCOME_TEXT[c.outcome], OUTCOME_TONE[c.outcome])
    const statusBadge = badge(c.status, VERDICT_TONE[c.status])
    const runs =
      c.runCount > 1
        ? ` <span class="muted small">${c.runStatuses.filter((x) => x === 'VERIFIED' || x === 'PARTIAL').length}/${c.runCount}</span>`
        : ''
    const failedParts: string[] = []
    for (const f of c.failedChecks) {
      failedParts.push(`<span class="chip">${escapeHtml(f.id)}</span>`)
    }
    if (c.outcome === 'inconclusive') {
      for (const ch of c.checks) {
        if (ch.status === 'inconclusive' || ch.status === 'unsupported') {
          failedParts.push(`<span class="chip" data-tone="warn">${escapeHtml(ch.id)}</span>`)
        }
      }
    }
    const failed = failedParts.length > 0 ? `<div class="chips">${failedParts.join('')}</div>` : `<span class="muted">—</span>`
    const usage = c.usage === null ? '—' : `${abbrev(c.usage.input)} / ${abbrev(c.usage.output)}`
    const duration = c.durationMs === null ? '—' : `${(c.durationMs / 1000).toFixed(1)}s`
    out.push(
      `<tr data-case="${escapeHtml(c.id)}">` +
        `<td>${outcomeBadge}</td>` +
        `<td class="id">${escapeHtml(c.id)}</td>` +
        `<td>${c.subject === undefined ? '<span class="muted">—</span>' : escapeHtml(c.subject)}</td>` +
        `<td>${statusBadge}${runs}</td>` +
        `<td>${failed}</td>` +
        `<td class="num">${c.toolCalls}</td>` +
        `<td class="num">${usage}</td>` +
        `<td class="num">${duration}</td>` +
        `</tr>`,
    )
  }
  out.push(`</tbody></table></div>`)

  // 逐项 check 明细：默认折叠，HTML 仍是单文件、可全文检索
  out.push(`<details class="more">`)
  out.push(`<summary>逐项 check 明细（${model.cases.length} 个用例）</summary>`)
  out.push(`<div class="body">`)
  for (const c of model.cases) {
    const failing = c.checks.filter((x) => x.status === 'failed').length
    const headExtra =
      c.checks.length === 0
        ? '（无 check）'
        : `${c.checks.length} 项${failing > 0 ? ` · <span class="muted">失败 ${failing}</span>` : ''}`
    out.push(`<details data-case="${escapeHtml(c.id)}">`)
    out.push(
      `<summary><span class="case-id">${escapeHtml(c.id)}</span>${c.subject === undefined ? '' : ` · ${escapeHtml(c.subject)}`} · ${headExtra}</summary>`,
    )
    out.push(`<div class="body">`)
    if (c.checks.length > 0) {
      out.push(`<table>`)
      out.push(`<thead><tr><th>状态</th><th>帧</th><th>check</th><th>级别</th><th>说明</th></tr></thead><tbody>`)
      for (const ch of c.checks) {
        out.push(
          `<tr><td>${badge(`${CHECK_MARK[ch.status]} ${ch.status}`, CHECK_TONE[ch.status])}</td>` +
            `<td class="mono small">${escapeHtml(ch.frame)}</td>` +
            `<td class="mono small">${escapeHtml(ch.id)}</td>` +
            `<td class="mono small">${escapeHtml(ch.severity)}</td>` +
            `<td>${escapeHtml(ch.detail)}</td></tr>`,
        )
      }
      out.push(`</tbody></table>`)
    }
    if (c.notes.length > 0) {
      out.push(`<ul class="notes">${c.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`)
    }
    out.push(`</div></details>`)
  }
  out.push(`</div></details>`)
  out.push(`</section>`)
  return out
}

function renderChecks(model: ReportModel): string[] {
  if (model.checks.length === 0) return []
  const out: string[] = []
  const totalRuns = model.summary.verdictCounts
  out.push(`<section class="section" id="checks">`)
  out.push(`<h2>判定项汇总</h2>`)
  out.push(`<div class="table-wrap"><table>`)
  out.push(
    `<thead><tr><th>check</th><th>帧</th><th>级别</th><th class="num">通过</th><th class="num">失败</th><th class="num">不可判定</th><th class="num">不支持</th><th>通过率</th></tr></thead>`,
  )
  out.push(`<tbody>`)
  for (const r of model.checks) {
    const total = r.passed + r.failed + r.inconclusive + r.unsupported
    const rate = total === 0 ? 0 : r.passed / total
    const tone = r.failed > 0 ? 'bad' : r.inconclusive > 0 || r.unsupported > 0 ? 'warn' : 'ok'
    const width = `${(rate * 100).toFixed(1)}%`
    out.push(
      `<tr data-check="${escapeHtml(r.id)}">` +
        `<td class="mono small">${escapeHtml(r.id)}</td>` +
        `<td class="mono small">${escapeHtml(r.frame)}</td>` +
        `<td class="mono small">${escapeHtml(r.severity)}</td>` +
        `<td class="num">${r.passed}</td>` +
        `<td class="num">${r.failed}</td>` +
        `<td class="num">${r.inconclusive}</td>` +
        `<td class="num">${r.unsupported}</td>` +
        `<td><span class="bar" data-tone="${tone}"><i style="width:${width}"></i></span> <span class="small muted">${pct(rate)}</span></td>` +
        `</tr>`,
    )
  }
  out.push(`</tbody></table></div>`)
  if (totalRuns.INCONCLUSIVE > 0 || totalRuns.FAILED > 0) {
    out.push(
      `<p class="small muted">判定分布：VERIFIED ${totalRuns.VERIFIED} · PARTIAL ${totalRuns.PARTIAL} · FAILED ${totalRuns.FAILED} · INCONCLUSIVE ${totalRuns.INCONCLUSIVE}（按运行计）</p>`,
    )
  }
  out.push(`</section>`)
  return out
}

function renderContract(model: ReportModel): string[] {
  if (model.contract.summary.length === 0) return []
  const out: string[] = []
  out.push(`<section class="section" id="contract">`)
  out.push(`<h2>契约（事前声明的验收标准）</h2>`)
  out.push(`<p class="small muted">schema v${model.contract.schemaVersion} · ${escapeHtml(model.contract.task)}</p>`)
  out.push(`<div class="contract"><ul>`)
  for (const line of model.contract.summary) {
    out.push(`<li>${escapeHtml(line)}</li>`)
  }
  out.push(`</ul></div>`)
  out.push(`</section>`)
  return out
}

function renderAudit(model: ReportModel): string[] {
  const a = model.audit
  if (a === undefined) return []
  const r = a.report
  const out: string[] = []
  out.push(`<section class="section" id="audit">`)
  out.push(`<h2>判分器审计（gold 集）</h2>`)
  out.push(`<div class="cards">`)
  out.push(
    `<div class="card"><div class="label">假误杀率</div><div class="value">${pct(r.falseKill.rate)}</div>` +
      `<div class="sub">${r.falseKill.hits}/${r.falseKill.of} · Wilson ${ciText(r.falseKill.wilson)}</div></div>`,
  )
  out.push(
    `<div class="card"><div class="label">假通过率</div><div class="value">${pct(r.falsePass.rate)}</div>` +
      `<div class="sub">${r.falsePass.hits}/${r.falsePass.of} · Wilson ${ciText(r.falsePass.wilson)}</div></div>`,
  )
  const count = (o: string) => r.cases.filter((c) => c.outcome === o).length
  out.push(
    `<div class="card"><div class="label">gold 用例</div><div class="value">${r.cases.length}</div>` +
      `<div class="sub">期望通过 ${r.totals.expectPass} · 期望失败 ${r.totals.expectFail}</div></div>`,
  )
  out.push(
    `<div class="card"><div class="label">偏差方向</div><div class="value" style="font-size:18px">${escapeHtml(
      r.direction === 'over-strict' ? '偏严' : r.direction === 'over-lenient' ? '偏宽' : '未见偏差',
    )}</div><div class="sub">一致 ${count('match')} · 误杀 ${count('false-kill')} · 漏判 ${count('miss')} · 无法评估 ${count('inconclusive')}</div></div>`,
  )
  out.push(`</div>`)
  out.push(`<p class="small">${escapeHtml(DIRECTION_TEXT[r.direction] ?? r.direction)}</p>`)
  out.push(`<div class="callout" data-tone="warn"><strong>不可外推</strong>${escapeHtml(r.caveat)}</div>`)

  if (r.cases.length > 0) {
    out.push(`<h3>gold 用例对照</h3>`)
    out.push(`<div class="table-wrap"><table>`)
    out.push(
      `<thead><tr><th>用例</th><th>期望</th><th>判定</th><th>对照结果</th><th>定位</th><th>备注</th></tr></thead>`,
    )
    out.push(`<tbody>`)
    for (const c of r.cases) {
      const tone: Tone = c.outcome === 'match' ? 'ok' : c.outcome === 'inconclusive' ? 'warn' : 'bad'
      const located =
        c.outcome === 'false-kill'
          ? c.located.map((l) => `${l.checkId} (${l.severity})`).join('、')
          : c.outcome === 'miss'
            ? c.located.length > 0
              ? c.located.map((l) => `${l.checkId} 未生效 (${l.status})`).join('、')
              : '（未声明 expectFailBy，无法定位）'
            : ''
      const interceptor = c.wrongInterceptor !== null ? `拦截者与声明不符：期望 ${c.wrongInterceptor.declared}，实际 ${c.wrongInterceptor.actual.join('、') || '—'}` : ''
      const noteParts = [located, interceptor].filter((x) => x !== '')
      out.push(
        `<tr data-gold="${escapeHtml(c.case.id)}">` +
          `<td class="id">${escapeHtml(c.case.id)}</td>` +
          `<td class="nw">${c.case.expect === 'VERIFIED' ? '通过' : '失败'}</td>` +
          `<td>${badge(c.verdictStatus, VERDICT_TONE[c.verdictStatus])}</td>` +
          `<td>${badge(AUDIT_OUTCOME_TEXT[c.outcome] ?? c.outcome, tone)}</td>` +
          `<td class="small">${escapeHtml(noteParts.join('；') || '—')}</td>` +
          `<td class="small muted">${escapeHtml(c.case.note ?? '')}</td>` +
          `</tr>`,
      )
    }
    out.push(`</tbody></table></div>`)
  }

  if (a.findings.length > 0) {
    out.push(`<h3>轨迹信号（粗筛，${a.findings.length} 条疑点）</h3>`)
    out.push(`<ul class="notes">`)
    for (const f of a.findings) {
      out.push(`<li>⚠ ${escapeHtml(f.detail)}（${escapeHtml(f.executions.join(', '))}）</li>`)
    }
    out.push(`</ul>`)
  }
  if (r.warnings.length > 0) {
    out.push(`<h3>警告</h3>`)
    out.push(`<ul class="notes">${r.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`)
  }
  if (r.skippedDrafts > 0) {
    out.push(`<p class="small muted">跳过草稿用例 ${r.skippedDrafts} 个（gold confirm 后生效）。</p>`)
  }
  out.push(`</section>`)
  return out
}

function renderCompare(model: ReportModel): string[] {
  const c = model.compare
  if (c === undefined) return []
  const out: string[] = []
  out.push(`<section class="section" id="compare">`)
  out.push(`<h2>对比（A → B）</h2>`)
  out.push(`<div class="cards">`)
  out.push(
    `<div class="card"><div class="label">通过率 A</div><div class="value">${pct(c.passRateA)}</div><div class="sub">Wilson ${ciText(c.wilsonA)}</div></div>`,
  )
  out.push(
    `<div class="card"><div class="label">通过率 B</div><div class="value">${pct(c.passRateB)}</div><div class="sub">Wilson ${ciText(c.wilsonB)}</div></div>`,
  )
  const diffTone = c.diff < 0 ? 'bad' : c.diff > 0 ? 'ok' : 'neutral'
  out.push(
    `<div class="card"><div class="label">差异 B − A</div><div class="value">${escapeHtml(signedPp(c.diff))}</div>` +
      `<div class="sub">${c.diffCI === null ? '配对差区间 —' : `配对差区间 [${signedPp(c.diffCI.low)}, ${signedPp(c.diffCI.high)}]`}</div></div>`,
  )
  out.push(
    `<div class="card"><div class="label">显著性</div><div class="value" style="font-size:18px">${badge(DECISION_LABEL[c.decision] ?? c.decision, diffTone === 'bad' ? 'bad' : diffTone === 'ok' ? 'ok' : 'neutral')}</div>` +
      `<div class="sub">${escapeHtml(RISK_LABEL[c.conclusionRisk] ?? c.conclusionRisk)}</div></div>`,
  )
  out.push(`</div>`)

  out.push(`<div class="grid2">`)
  out.push(`<div class="table-wrap"><table><tbody>`)
  out.push(
    `<tr><th>有效配对</th><td class="num">${c.n} 个 case${c.inconclusive > 0 ? ` · INCONCLUSIVE ${c.inconclusive} 单列` : ''}</td></tr>`,
  )
  out.push(
    `<tr><th>配对四格</th><td>都过 ${c.paired.bothPass} · 都败 ${c.paired.bothFail} · 仅 A 过 ${c.paired.aOnly}（B 回归） · 仅 B 过 ${c.paired.bOnly}（B 改进）</td></tr>`,
  )
  const m = c.mcnemar
  const testText =
    m.reason === 'ok' && m.p !== null
      ? `p=${m.p.toFixed(5)} → ${m.significant ? '显著' : '不显著'}`
      : m.reason === 'small-sample'
        ? '样本量 < 10，不做检验（不可判定）'
        : '分母为 0（零方差），不做检验（不可判定）'
  out.push(
    `<tr><th>McNemar 精确检验</th><td>${escapeHtml(testText)}</td></tr>`,
  )
  out.push(
    `<tr><th>最小可检出差异</th><td>${c.minimumDetectableDifference === null ? '—' : `${(c.minimumDetectableDifference * 100).toFixed(1)}pp`}（${c.sampleSufficient ? '样本量满足' : '样本量不足'}）</td></tr>`,
  )
  if (c.reliability !== null) {
    const rel = (v: { k: number; passAtK: number; variance: number } | null) =>
      v === null ? '—' : `pass^${v.k}=${pct(v.passAtK)}（方差 ${v.variance.toFixed(3)}）`
    out.push(`<tr><th>可靠性</th><td>A ${rel(c.reliability.a)} · B ${rel(c.reliability.b)}</td></tr>`)
  }
  if (c.metricCI !== null) {
    out.push(
      `<tr><th>token 用量配对差</th><td>bootstrap 区间 [${c.metricCI.low.toFixed(0)}, ${c.metricCI.high.toFixed(0)}]</td></tr>`,
    )
  }
  out.push(`</tbody></table></div>`)

  out.push(`<div class="table-wrap"><table><tbody>`)
  out.push(`<tr><th colspan="2">失败聚类</th></tr>`)
  const clusterText = (list: { checks: string[]; count: number }[]) =>
    list.length === 0 ? '无' : list.slice(0, 5).map((x) => `${x.checks.join('+')} ×${x.count}`).join('，')
  out.push(`<tr><th>A</th><td>${escapeHtml(clusterText(c.failureClusters.a.byCheck))}</td></tr>`)
  out.push(`<tr><th>B</th><td>${escapeHtml(clusterText(c.failureClusters.b.byCheck))}</td></tr>`)
  out.push(`<tr><th>回归 case</th><td>${escapeHtml(c.regressions.length === 0 ? '无' : c.regressions.join(', '))}</td></tr>`)
  out.push(`<tr><th>改进 case</th><td>${escapeHtml(c.improvements.length === 0 ? '无' : c.improvements.join(', '))}</td></tr>`)
  out.push(`</tbody></table></div>`)
  out.push(`</div>`)

  // 保序性 / 区分度 / 反转
  out.push(`<h3>保序性 / 区分度 / 反转</h3>`)
  if (c.order.applicable) {
    const tone: Tone = c.order.classification === 'reversal' ? 'bad' : c.order.classification === 'margin-distorted' ? 'warn' : c.order.classification === 'gap-unchanged' ? 'info' : 'neutral'
    out.push(
      `<p>${badge(c.order.orderPreserved === true ? '名次保持' : '名次反转', c.order.orderPreserved === true ? 'ok' : 'bad')} ` +
        `${badge(ORDER_CLASS_LABEL[c.order.classification] ?? c.order.classification, tone)} ` +
        `<span class="small muted">领先分差 ${(c.order.marginA === null ? 0 : c.order.marginA * 100).toFixed(1)}pp → ${(c.order.marginB === null ? 0 : c.order.marginB * 100).toFixed(1)}pp（${signedPp(c.order.marginShift ?? 0)}）</span></p>`,
    )
    out.push(`<div class="table-wrap"><table>`)
    out.push(`<thead><tr><th>主体</th><th class="num">A 通过率</th><th class="num">B 通过率</th></tr></thead><tbody>`)
    const aMap = new Map(c.order.aScores.map((s) => [s.subject, s.passRate]))
    const bMap = new Map(c.order.bScores.map((s) => [s.subject, s.passRate]))
    const names = [...new Set([...aMap.keys(), ...bMap.keys()])].sort()
    for (const n of names) {
      out.push(
        `<tr><td>${escapeHtml(n)}</td><td class="num">${aMap.has(n) ? pct(aMap.get(n)!) : '—'}</td><td class="num">${bMap.has(n) ? pct(bMap.get(n)!) : '—'}</td></tr>`,
      )
    }
    out.push(`</tbody></table></div>`)
  } else {
    out.push(`<p class="muted">不适用：${escapeHtml(c.order.reason ?? '—')}</p>`)
  }

  // 判分器误差敏感性
  out.push(`<h3>判分器误差敏感性</h3>`)
  if (c.auditSensitivity.provided) {
    out.push(
      `<p>gold 上界 <strong>${c.auditSensitivity.errorUpper === null ? '不可得' : pct(c.auditSensitivity.errorUpper)}</strong> ` +
        `${c.auditSensitivity.exceedsObservedDiff === true ? '大于' : '不超过'}观测差异 → <code>${escapeHtml(c.auditSensitivity.classification)}</code></p>`,
    )
    out.push(`<div class="callout" data-tone="warn"><strong>不可外推</strong>${escapeHtml(c.auditSensitivity.caveat)}</div>`)
  } else {
    out.push(`<p class="muted">未提供 audit 误差上界（仅作敏感性分析；不提供不影响对比本身）。</p>`)
  }

  if (c.notes.length > 0) {
    out.push(`<h3>注</h3>`)
    out.push(`<ul class="notes">${c.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`)
  }

  if (c.cases.length > 0) {
    out.push(`<h3>逐 case 对比（A vs B）</h3>`)
    out.push(`<div class="table-wrap"><table>`)
    out.push(`<thead><tr><th>用例</th><th>主体</th><th>A</th><th>B</th><th>变化</th></tr></thead><tbody>`)
    const label: Record<string, string> = { pass: '通过', fail: '失败', inconclusive: 'INCONCLUSIVE' }
    for (const cc of c.cases) {
      const change =
        cc.a === cc.b ? '—' : cc.a === 'pass' && cc.b === 'fail' ? '回归' : cc.a === 'fail' && cc.b === 'pass' ? '改进' : '结果变化'
      const changeTone: Tone = change === '回归' ? 'bad' : change === '改进' ? 'ok' : 'warn'
      out.push(
        `<tr data-case="${escapeHtml(cc.id)}">` +
          `<td class="id">${escapeHtml(cc.id)}</td>` +
          `<td>${cc.subject === undefined ? '<span class="muted">—</span>' : escapeHtml(cc.subject)}</td>` +
          `<td>${badge(label[cc.a] ?? cc.a, OUTCOME_TONE[cc.a])}</td>` +
          `<td>${badge(label[cc.b] ?? cc.b, OUTCOME_TONE[cc.b])}</td>` +
          `<td>${change === '—' ? '<span class="muted">—</span>' : badge(change, changeTone)}</td>` +
          `</tr>`,
      )
    }
    out.push(`</tbody></table></div>`)
  }
  out.push(`</section>`)
  return out
}

export function renderHtmlReport(model: ReportModel): string {
  const lines: string[] = []
  lines.push('<!doctype html>')
  lines.push('<html lang="zh-CN">')
  lines.push('<head>')
  lines.push('<meta charset="utf-8">')
  lines.push('<meta name="viewport" content="width=device-width, initial-scale=1">')
  lines.push(`<meta name="generator" content="meerkat report schema v${model.schemaVersion}">`)
  lines.push(`<title>${escapeHtml(model.title)}</title>`)
  lines.push(`<style>\n${STYLE}\n</style>`)
  lines.push('</head>')
  lines.push('<body>')
  lines.push('<main class="page">')

  // hero
  lines.push('<header class="hero">')
  lines.push('<p class="eyebrow">Meerkat · Agent 过程评测报告</p>')
  lines.push(`<h1>${escapeHtml(model.title)}</h1>`)
  lines.push(`<p class="lede">契约：${escapeHtml(model.contract.task)}</p>`)
  const meta: string[] = []
  if (model.generatedAt !== undefined) meta.push(`生成 ${escapeHtml(model.generatedAt)}`)
  const dr = model.summary.dataRange
  if (dr.from !== null && dr.to !== null) meta.push(`数据时段 ${escapeHtml(isoShort(dr.from))} → ${escapeHtml(isoShort(dr.to))}`)
  meta.push(`报告 schema v${model.schemaVersion}`)
  lines.push(`<ul class="meta">${meta.map((m) => `<li>${m}</li>`).join('')}</ul>`)
  lines.push('</header>')

  lines.push(...renderBanner(model))
  lines.push(...renderSummary(model))
  lines.push(...renderCases(model))
  lines.push(...renderChecks(model))
  lines.push(...renderContract(model))
  lines.push(...renderAudit(model))
  lines.push(...renderCompare(model))

  if (model.notes.length > 0) {
    lines.push('<section class="section" id="notes">')
    lines.push('<h2>注</h2>')
    lines.push(`<ul class="notes">${model.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`)
    lines.push('</section>')
  }

  lines.push('<section class="section" id="caveats">')
  lines.push('<h2>边界与说明</h2>')
  lines.push(`<ul class="notes">${model.caveats.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>`)
  lines.push('</section>')

  lines.push('<footer class="colophon">')
  lines.push('<span>Meerkat · 纯函数判定 · 单文件零依赖报告</span>')
  lines.push(`<span>report schema v${model.schemaVersion} · ${model.summary.cases} 个用例 / ${model.summary.runs} 次运行</span>`)
  lines.push('</footer>')
  lines.push('</main>')
  lines.push('</body>')
  lines.push('</html>')
  return lines.join('\n') + '\n'
}
