#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { confirmDraftContractText, parseContract, parseContractMeta, renderFrozenDraft, type ContractMeta } from '@meerkat-labs/contracts'
import {
  auditSemantic,
  auditVerdicts,
  compareRuns,
  contentFingerprint,
  buildContractPrompt,
  buildSemanticPrompt,
  buildTimeline,
  freezeContract,
  mineCandidates,
  parseEventLines,
  parseEvents,
  parseGoldList,
  parseLlmDraft,
  parseSemanticRecords,
  parseSemanticResponse,
  runTrajectorySignals,
  semanticTargets,
  synthesizeSamples,
  verify,
  type AuditReport,
  type AuditErrorBound,
  type CompareReport,
  type RunRecord,
  type CheckResult,
  type Contract,
  type Event,
  type GoldCase,
  type PoolTrace,
  type SemanticAudit,
  type SemanticRecord,
  type Timeline,
  type Verdict,
  type ViolationExample,
} from '@meerkat-labs/core'
import { DEFAULT_REDACT_RULES, importClaudeCode, importOtelSpans, importPiSession, type ImportResult } from '@meerkat-labs/formats'
import {
  buildReport,
  renderHtmlReport,
  renderTerminalReport,
  type ReportAuditInput,
  type ReportRun,
} from '@meerkat-labs/report'
import { runInit } from './init.js'
import { addGoldCase, confirmGoldCase, listGoldCases } from './gold.js'
import { callLlm, resolveLlmConfig } from './llm.js'

function existsSyncSafe(file: string): boolean {
  try {
    readFileSync(file)
    return true
  } catch {
    return false
  }
}

function clock(t: number): string {
  return new Date(t).toISOString().slice(11, 23)
}

function brief(value: unknown, max = 60): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (text === undefined) return ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** 一行摘要。展示逻辑属于 CLI，core 保持纯函数。 */
function describe(e: Event): string {
  switch (e.type) {
    case 'execution.created':
      return `harness=${e.harness}${e.model ? ` model=${e.model}` : ''}`
    case 'execution.started':
      return ''
    case 'task.input':
      return brief(e.prompt)
    case 'tool.call.requested':
      return `${e.tool} ${brief(e.input)}`
    case 'tool.call.completed':
      return `${e.tool} → ${brief(e.output)}${e.evidence ? `  [证据 ${e.evidence.id}/${e.evidence.type}]` : ''}`
    case 'tool.call.failed':
      return `${e.tool} ✗ ${brief(e.error)}`
    case 'tool.call.denied':
      return `${e.tool} ⊘ ${brief(e.reason)}`
    case 'claim.submitted':
      return `${brief(e.content)}  supports=[${e.supports.join(', ')}]`
    case 'evidence.added':
      return `${e.evidence.id} type=${e.evidence.type}`
    case 'decision.point':
      return `frame=${e.frame} 切点=seq ${e.before_seq}${e.family ? ` family=${e.family}` : ''}`
    case 'checkpoint.created':
      return `trigger=${e.trigger}`
    case 'subagent.completed':
      return `agent=${e.agent_type}`
    case 'execution.completed':
      return e.last_message ? brief(e.last_message) : ''
    case 'execution.failed':
      return brief(e.error)
    case 'execution.cancelled':
      return e.reason ? brief(e.reason) : ''
    case 'adapter.error':
      return brief(e.message)
  }
}

function formatTimeline(tl: Timeline): string {
  const out: string[] = []

  const id = tl.executionIds.length === 1 ? tl.executionIds[0] : `（${tl.executionIds.length} 个混流）`
  out.push(`执行 ${id ?? '（无有效事件）'}`)

  const duration = tl.durationMs === null ? '—' : `${(tl.durationMs / 1000).toFixed(1)}s`
  const span =
    tl.firstT !== null && tl.lastT !== null ? `${clock(tl.firstT)} → ${clock(tl.lastT)}` : '—'
  out.push(`事件 ${tl.events.length} · 耗时 ${duration} · ${span}`)

  if (tl.gaps.length > 0) {
    out.push(`缺口 ${tl.gaps.length} 处：${tl.gaps.map((g) => `seq ${g.fromSeq}–${g.toSeq}`).join('，')}`)
  }
  if (tl.duplicates.length > 0) {
    out.push(
      `重复 ${tl.duplicates.length} 处：${tl.duplicates.map((d) => `${d.key}（seq ${d.seqs.join(', ')}）`).join('，')}`,
    )
  }
  if (tl.contentConflicts.length > 0) {
    out.push(`内容矛盾 ${tl.contentConflicts.length} 处（同键但内容不同，两条都已保留）：`)
    for (const c of tl.contentConflicts) {
      out.push(`  ${c.key}  seq ${c.seqs.join(', ')}  差异字段：${c.fields.join(', ')}`)
    }
  }
  if (tl.seqConflicts.length > 0) {
    out.push(
      `序号冲突 ${tl.seqConflicts.length} 处：${tl.seqConflicts.map((c) => `seq ${c.seq} → ${c.keys.join(' / ')}`).join('，')}`,
    )
  }
  if (tl.issues.length > 0) {
    out.push(`无效 ${tl.issues.length} 行：`)
    for (const issue of tl.issues) {
      out.push(`  line ${issue.line} — ${issue.message}`)
    }
  }

  out.push('')
  out.push('时间线')
  const width = String(tl.events.length).length
  for (const e of tl.events) {
    const seq = String(e.seq).padStart(width, ' ')
    const type = e.type.padEnd(22, ' ')
    const detail = describe(e)
    out.push(`  #${seq}  ${clock(e.t)}  ${type}  ${detail}`.trimEnd())
  }

  return out.join('\n')
}

const CHECK_MARK: Record<CheckResult['status'], string> = {
  passed: '✓',
  failed: '✗',
  inconclusive: '?',
  unsupported: '⊘',
}

function abbrev(n: number): string {
  if (n < 1000) return String(n)
  const k = n / 1000
  return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`
}

/** 终态事件带了 usage 才显示；没有（如无 transcript / 未正常结束）就不显示，不编造 */
function usageText(timeline: Timeline): string | null {
  for (let i = timeline.events.length - 1; i >= 0; i--) {
    const e = timeline.events[i]
    if (e === undefined) continue
    if (e.type !== 'execution.completed' && e.type !== 'execution.failed' && e.type !== 'execution.cancelled') {
      continue
    }
    if (e.usage === undefined || e.usage.length === 0) return null
    const requests = e.usage.reduce((sum, u) => sum + u.requests, 0)
    const input = e.usage.reduce((sum, u) => sum + u.input, 0)
    const output = e.usage.reduce((sum, u) => sum + u.output, 0)
    return `${requests} 次请求 · ${abbrev(input)} in / ${abbrev(output)} out`
  }
  return null
}

function formatVerdict(verdict: Verdict, timeline: Timeline): string {
  const out: string[] = []
  out.push(`执行状态 ${verdict.executionStatus.toUpperCase()}          验证状态 ${verdict.status}`)
  const duration = timeline.durationMs === null ? '—' : `${(timeline.durationMs / 1000).toFixed(1)}s`
  const toolCalls = timeline.events.filter((e) => e.type === 'tool.call.requested').length
  const usage = usageText(timeline)
  out.push(`耗时 ${duration} · ${toolCalls} 次工具调用${usage === null ? '' : ` · ${usage}`}`)

  if (verdict.checks.length > 0) {
    out.push('')
    const idWidth = Math.max(...verdict.checks.map((c) => c.id.length))
    for (const c of verdict.checks) {
      const events = c.eventIds.length > 0 ? `（事件 ${c.eventIds.join(', ')}）` : ''
      out.push(`${CHECK_MARK[c.status]} ${c.frame.padEnd(7, ' ')} ${c.id.padEnd(idWidth, ' ')}  ${c.detail}${events}`.trimEnd())
    }
  }
  for (const note of verdict.notes) {
    out.push(`注：${note}`)
  }
  return out.join('\n')
}

/** R2.5 默认大对象阈值：output 序列化超过该字符数只存 digest + 摘要 */
const DEFAULT_MAX_OUTPUT_CHARS = 4096

function usage(): string {
  return [
    'meerkat — 给 Agent 打分，并且告诉你这个分可不可信',
    '',
    '用法：',
    '  meerkat demo [--out <dir>]                                 内置 fixture 零配置跑通全链路（timeline / verify / audit /',
    '                  signals / compare / report），终端摘要 + 单文件 HTML；不联网、不需要 LLM',
    '  meerkat timeline <events.jsonl>                            读取事件流，去重排序并打印时间线',
    '  meerkat verify <events.jsonl> --contract <contract.yml>    按契约判定单次执行',
    '  meerkat audit --contract <contract.yml> --cases <gold.jsonl>',
    '                                                             考判分器：规则级双向对照（期望通过 / 期望失败逐个对照），',
    '                  定位误杀 / 漏判到具体 check，报偏差方向；整体误差率仅作补充且不可外推；--json 输出可给 compare 用',
    '  meerkat compare --a <runs-a.jsonl> --b <runs-b.jsonl> --contract <contract.yml>',
    '                  [--audit <audit.json>] [--alpha 0.05] [--power 0.8] [--json]',
    '                                                             两组配对对比：McNemar 显著性 / 最小可检出差异 /',
    '                  保序性 · 区分度 · 反转 / 失败聚类 / pass^k / 判分器误差敏感性',
    '  meerkat report --runs <runs.jsonl> --contract <contract.yml> [--audit <audit.json>] [--compare <compare.json>]',
    '                 [--title <文字>] [--at <ISO 时间>] [--html <report.html>] [--json]',
    '                                                             汇总报告（终端 + 单文件 HTML）：用例明细 / 判定项汇总 / 契约 /',
    '                  可选审计与对比；HTML 零依赖、可存档、可 diff；默认不写时间戳（--at 可按需写入）',
    '  meerkat signals --contract <contract.yml> <events.jsonl...> 轨迹信号粗筛：答案一致却全败 / 通过但异常便宜 / 反复纠结同一目标',
    '  meerkat mine <events.jsonl...> [--contract <contract.yml>] [--gold <gold.jsonl>]',
    '                                                             从真实轨迹挖候选 gold 样本（纯规则）：错误后重试 / 被拒调用 /',
    '                  守卫模式命中 / 重复失败 / 终态失败 / 决策点；--gold 把建议样本写成草稿（人工确认后生效）',
    '  meerkat gold add --gold <gold.jsonl> --events <events.jsonl> --id <id> --expect VERIFIED|FAILED',
    '                  [--expect-fail-by <check>] [--note <s>] [--feedback <s>] [--source hand|mine|feedback] [--confirmed]',
    '                                                             手动 / 反馈入口写入 gold 用例（默认草稿，--confirmed 直接生效）',
    '  meerkat gold confirm <id> --gold <gold.jsonl>               把草稿确认为正式用例',
    '  meerkat gold list --gold <gold.jsonl>                       列出 gold 用例（含草稿状态）',
    '  meerkat synthesize --desc "坏行为描述" --traces <events.jsonl...> [--out <dir>]',
    '                                                             一句话 + 真实轨迹池 → 针对性基准草稿',
    '                  （LLM 只做契约编译，产物全部 draft；--contract <yml> 可跳过编译进纯规则模式）',
    '  meerkat import <raw> --format pi|claude-code|otel [-o <events.jsonl>] [--transcript <file>] [--trace <traceId>]',
    '                  [--max-output-chars N] [--retain-raw] [--redact] [--redact-rules <rules.json>] [--contract <contract.yml>]',
    '                                                             把真实录像导成 Meerkat 事件流（默认打印到 stdout）；otel 接受 OTLP JSON 或 span JSONL',
    '                  默认 output 超 4096 字符只存 digest + 摘要；--retain-raw 或契约 retainRawContent: true 保留原文',
    '                  --redact 用内置规则脱敏（builtin-v1）；--redact-rules 用自定义规则并记录其版本',
    '  meerkat freeze <events.jsonl> [--task <描述>] [--out <contract-draft.yml>] [--headroom 1.5] [--json]',
    '                                                             从一次成功执行反推契约草稿（draft，带来源 execution；不得覆盖已有文件）',
    '  meerkat freeze confirm <draft.yml> --out <contract.yml>     人工确认 draft 契约后才生效（不得覆盖已有契约；仍不得用于来源执行）',
    '  meerkat semantic --contract <yml> --runs <runs.jsonl> [--labels <labels.jsonl>] [--out <preds.jsonl>]',
    '                   [--predictions <preds.jsonl>] [--json]     语义类 check 0–5 分档打分 + 与人工标注算 Cohen kappa（单独报告，不进 verify）',
    '  meerkat init [--user] [--uninstall]                         合并写 / 移除 Claude Code 的采集 hook（默认项目级 .claude/settings.json）',
    '',
    'verify 退出码：0 = VERIFIED 或 PARTIAL；1 = FAILED 或 INCONCLUSIVE；2 = 用法 / 输入错误（含 draft 契约 / freeze 来源执行被拒）',
    'audit 退出码：0 = 无误杀无漏判；1 = 发现误杀或漏判；2 = 用法 / 输入错误',
    'mine 退出码：0 = 完成（有没有候选都算完成）；1 = 读取失败；2 = 用法错误',
    'compare 退出码：0 = 完成且无回归 / 结论失效；1 = 显著回归或排名反转 / 分差失真；2 = 用法 / 输入错误',
    'report 退出码：0 = 报告已生成；1 = HTML 写出失败；2 = 用法 / 输入错误（含读不到输入文件）',
    'freeze 退出码：0 = 草稿 / 确认契约已写出；1 = 读取失败或无法反推；2 = 用法错误 / 拒绝覆盖 / 非 draft',
    'semantic 退出码：0 = 完成；1 = LLM 调用 / 解析失败（部分评分缺失）；2 = 用法 / 输入错误',
  ].join('\n')
}

function readFileOrFail(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch (err) {
    console.error(`读不到文件 ${file}：${(err as Error).message}`)
    return null
  }
}

function runTimeline(rest: string[]): number {
  const file = rest[0]
  if (file === undefined) {
    console.error('timeline 需要一个事件文件路径\n')
    console.error(usage())
    return 2
  }
  const content = readFileOrFail(file)
  if (content === null) return 1

  const timeline = buildTimeline(parseEventLines(content.split('\n')))
  console.log(formatTimeline(timeline))

  if (timeline.events.length === 0) {
    console.error('\n没有任何有效事件。')
    return 1
  }
  return 0
}

function runVerify(rest: string[]): number {
  let eventsFile: string | undefined
  let contractFile: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--contract' || arg === '-c') {
      contractFile = rest[i + 1]
      i++
    } else if (arg !== undefined && !arg.startsWith('-')) {
      eventsFile = arg
    }
  }
  if (eventsFile === undefined || contractFile === undefined) {
    console.error('verify 需要 <events.jsonl> 和 --contract <contract.yml>\n')
    console.error(usage())
    return 2
  }

  const loaded = loadContractFile(contractFile)
  if (loaded.contract === null) return loaded.code

  const eventsText = readFileOrFail(eventsFile)
  if (eventsText === null) return 1

  const timeline = buildTimeline(parseEventLines(eventsText.split('\n')))
  if (rejectFrozenSource(loaded.meta, timeline.executionIds, 'verify')) return 2
  const verdict = verify(timeline, loaded.contract)
  console.log(formatVerdict(verdict, timeline))
  return verdict.status === 'VERIFIED' || verdict.status === 'PARTIAL' ? 0 : 1
}

function transcriptPathOf(hooksText: string): string | undefined {
  for (const line of hooksText.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const value: unknown = JSON.parse(trimmed)
      if (value === null || typeof value !== 'object') continue
      const obj = value as Record<string, unknown>
      const payload =
        obj.payload !== null && typeof obj.payload === 'object'
          ? (obj.payload as Record<string, unknown>)
          : obj
      if (typeof payload.transcript_path === 'string' && payload.transcript_path !== '') {
        return payload.transcript_path
      }
    } catch {
      // 坏行交给导入器报 note，这里只是找 transcript_path 提示
    }
  }
  return undefined
}

function runImport(rest: string[]): number {
  let rawFile: string | undefined
  let format: string | undefined
  let outFile: string | undefined
  let transcriptFile: string | undefined
  let contractFile: string | undefined
  let maxOutputChars: number | undefined
  let retainRaw = false
  let redactBuiltin = false
  let redactRulesFile: string | undefined
  let traceId: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--format' || arg === '-f') {
      format = rest[i + 1]
      i++
    } else if (arg === '-o' || arg === '--out') {
      outFile = rest[i + 1]
      i++
    } else if (arg === '--trace') {
      traceId = rest[i + 1]
      i++
    } else if (arg === '--transcript') {
      transcriptFile = rest[i + 1]
      i++
    } else if (arg === '--contract') {
      contractFile = rest[i + 1]
      i++
    } else if (arg === '--max-output-chars') {
      const n = Number(rest[i + 1])
      if (!Number.isInteger(n) || n <= 0) {
        console.error('--max-output-chars 需要一个正整数')
        return 2
      }
      maxOutputChars = n
      i++
    } else if (arg === '--retain-raw') {
      retainRaw = true
    } else if (arg === '--redact') {
      redactBuiltin = true
    } else if (arg === '--redact-rules') {
      redactRulesFile = rest[i + 1]
      i++
    } else if (arg !== undefined && !arg.startsWith('-')) {
      rawFile = arg
    }
  }
  if (rawFile === undefined || (format !== 'pi' && format !== 'claude-code' && format !== 'otel')) {
    console.error('import 需要 <raw> 和 --format pi|claude-code|otel\n')
    console.error(usage())
    return 2
  }

  // R2.5：默认对大 output 摘要化（4096 字符）；--retain-raw 或契约 retainRawContent 保留原文
  let contractRetainRaw = false
  if (contractFile !== undefined) {
    const contractText = readFileOrFail(contractFile)
    if (contractText === null) return 1
    const loaded = parseContractContent(contractFile, contractText)
    if (loaded.contract === null) return loaded.code
    contractRetainRaw = loaded.contract.retainRawContent === true
  }
  const effectiveMaxChars = retainRaw || contractRetainRaw ? undefined : (maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS)

  let redactRules: import('@meerkat-labs/formats').RedactionRules | undefined
  if (redactRulesFile !== undefined) {
    const rulesText = readFileOrFail(redactRulesFile)
    if (rulesText === null) return 1
    try {
      const value: unknown = JSON.parse(rulesText)
      if (value !== null && typeof value === 'object') {
        const obj = value as { version?: unknown; rules?: unknown }
        if (typeof obj.version === 'string' && Array.isArray(obj.rules)) {
          redactRules = value as import('@meerkat-labs/formats').RedactionRules
        }
      }
    } catch {
      // 落到下面的格式报错
    }
    if (redactRules === undefined) {
      console.error('--redact-rules 文件格式应为 {"version":"...","rules":[{"name":"...","pattern":"...","flags":"..."}]}')
      return 2
    }
  } else if (redactBuiltin) {
    redactRules = DEFAULT_REDACT_RULES
  }

  const rawText = readFileOrFail(rawFile)
  if (rawText === null) return 1

  let result: ImportResult
  try {
    if (format === 'pi') {
      result = importPiSession(rawText, { maxOutputChars: effectiveMaxChars, redact: redactRules })
    } else if (format === 'otel') {
      result = importOtelSpans(rawText, { maxOutputChars: effectiveMaxChars, redact: redactRules, traceId })
    } else {
      let transcriptText: string | undefined
      if (transcriptFile !== undefined) {
        const transcript = readFileOrFail(transcriptFile)
        if (transcript === null) return 1
        transcriptText = transcript
      } else {
        const hint = transcriptPathOf(rawText)
        if (hint !== undefined) {
          try {
            transcriptText = readFileSync(hint, 'utf8')
          } catch {
            console.error(`提示：transcript_path 读不到（${hint}），按无 transcript 导入`)
          }
        }
      }
      result = importClaudeCode({ hooksText: rawText, transcriptText, maxOutputChars: effectiveMaxChars, redact: redactRules })
    }
  } catch (err) {
    console.error(`导入失败：${(err as Error).message}`)
    return 1
  }

  for (const note of result.notes) console.error(`注：${note}`)

  const output = result.events.map((e) => JSON.stringify(e)).join('\n') + (result.events.length > 0 ? '\n' : '')
  if (outFile === undefined) {
    process.stdout.write(output)
  } else {
    writeFileSync(outFile, output, 'utf8')
    console.error(`已写入 ${result.events.length} 条事件 → ${outFile}`)
  }
  return 0
}

const OUTCOME_LABEL: Record<AuditReport['cases'][number]['outcome'], string> = {
  match: '一致',
  'false-kill': '误杀',
  miss: '漏判',
  inconclusive: '无法评估',
}

function formatPercent(r: AuditReport['falseKill']): string {
  const pct = `${(r.rate * 100).toFixed(1)}%`
  if (r.wilson === null) return `${r.hits}/${r.of} = ${pct}`
  return `${r.hits}/${r.of} = ${pct} [Wilson ${(r.wilson[0] * 100).toFixed(1)}%–${(r.wilson[1] * 100).toFixed(1)}%]`
}

function formatAudit(report: AuditReport, findings: ReturnType<typeof runTrajectorySignals>): string {
  const out: string[] = []
  out.push(
    `审计 gold 集：${report.cases.length} 个用例（期望通过 ${report.totals.expectPass} / 期望失败 ${report.totals.expectFail}）`,
  )
  out.push('')
  const idWidth = Math.max(6, ...report.cases.map((c) => c.case.id.length))
  const expectWidth = 8
  for (const r of report.cases) {
    const mark = r.outcome === 'match' ? '✓' : r.outcome === 'inconclusive' ? '?' : '✗'
    const located =
      r.outcome === 'false-kill'
        ? ` ← ${r.located.map((l) => `${l.checkId} (${l.severity})`).join('、')}`
        : r.outcome === 'miss'
          ? ` ← ${r.located.length > 0 ? r.located.map((l) => `${l.checkId} 未生效 (${l.status})`).join('、') : '（契约没有声明 expectFailBy，无法定位到具体 check）'}`
          : ''
    const interceptor = r.wrongInterceptor !== null ? ' （拦截者与声明不符）' : ''
    const note = r.case.note === undefined ? '' : `  # ${r.case.note}`
    out.push(
      `${mark} ${r.case.id.padEnd(idWidth, ' ')}  期望${r.case.expect === 'VERIFIED' ? '通过' : '失败'}  ${r.verdictStatus.padEnd(expectWidth, ' ')}  ${OUTCOME_LABEL[r.outcome]}${located}${interceptor}${note}`.trimEnd(),
    )
  }

  out.push('')
  const directionText =
    report.direction === 'over-strict'
      ? '偏严（误杀多于漏判）—— 契约可能把格式/实现方式当成了正确性'
      : report.direction === 'over-lenient'
        ? '偏宽（漏判多于误杀）—— 有 check 压根没生效'
        : '未见系统偏差'
  out.push(`偏差方向：${directionText}`)
  out.push('补充误差率（仅在 gold 集上测得，不可外推到真实分数）：')
  out.push(`  假误杀率 ${formatPercent(report.falseKill)}`)
  out.push(`  假通过率 ${formatPercent(report.falsePass)}`)

  if (findings.length > 0) {
    out.push('')
    out.push(`轨迹信号（粗筛，${findings.length} 条疑点）：`)
    for (const f of findings) {
      out.push(`  ⚠ ${f.detail}  [${f.executions.join(', ')}]`)
    }
  }

  if (report.warnings.length > 0) {
    out.push('')
    out.push('警告：')
    for (const w of report.warnings) out.push(`  - ${w}`)
  }
  return out.join('\n')
}

interface LoadedContract {
  contract: Contract | null
  meta: ContractMeta
  code: number
}

/**
 * 解析契约文本 + 元数据，并强制执行 draft 闸门（R7）：
 * draft 契约必须经人工 `freeze confirm` 才能用于判定；fail closed（退出码 2）。
 */
function parseContractContent(contractFile: string, text: string, options: { allowDraft?: boolean } = {}): LoadedContract {
  const meta = parseContractMeta(text)
  const parsed = parseContract(text)
  if (parsed.contract === null) {
    console.error(`契约不合法 ${contractFile}：`)
    for (const issue of parsed.issues) {
      const where = issue.path === '' ? '' : `${issue.path}：`
      const line = issue.line === undefined ? '' : `line ${issue.line} — `
      console.error(`  ${line}${where}${issue.message}`)
    }
    return { contract: null, meta, code: 2 }
  }
  if (meta.status === 'draft' && options.allowDraft !== true) {
    console.error(
      `契约 ${contractFile} 是 draft 草稿，人工确认前不能使用（防滥用约束）。\n  确认：meerkat freeze confirm ${contractFile} --out <contract.yml>`,
    )
    return { contract: null, meta, code: 2 }
  }
  return { contract: parsed.contract, meta, code: 0 }
}

function loadContractFile(contractFile: string, options: { allowDraft?: boolean } = {}): LoadedContract {
  const text = readFileOrFail(contractFile)
  if (text === null) return { contract: null, meta: { status: null }, code: 1 }
  return parseContractContent(contractFile, text, options)
}

/** 防滥用约束 3：freeze 产物不得用于产生它的那次执行 */
function rejectFrozenSource(meta: ContractMeta, executionIds: Iterable<string>, target: string): boolean {
  if (meta.freezeSourceExecution === undefined) return false
  const ids = new Set(executionIds)
  if (!ids.has(meta.freezeSourceExecution)) return false
  console.error(
    `契约由执行 ${meta.freezeSourceExecution} 反推（freeze），按防滥用约束不得用于产生它的那次执行；${target} 已拒绝。`,
  )
  return true
}

function runAudit(rest: string[]): number {
  let contractFile: string | undefined
  let casesFile: string | undefined
  let includeDraft = false
  let json = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--contract' || arg === '-c') {
      contractFile = rest[i + 1]
      i++
    } else if (arg === '--cases') {
      casesFile = rest[i + 1]
      i++
    } else if (arg === '--include-draft') {
      includeDraft = true
    } else if (arg === '--json') {
      json = true
    }
  }
  if (contractFile === undefined || casesFile === undefined) {
    console.error('audit 需要 --contract <contract.yml> 和 --cases <gold.jsonl>\n')
    console.error(usage())
    return 2
  }

  const loaded = loadContractFile(contractFile)
  if (loaded.contract === null) return loaded.code
  const contract = loaded.contract

  const goldText = readFileOrFail(casesFile)
  if (goldText === null) return 1
  const { cases, issues } = parseGoldList(goldText)
  for (const issue of issues) console.error(`gold 清单：${issue}`)
  if (cases.length === 0) {
    console.error('gold 清单里没有任何合法用例。')
    return 2
  }

  const dir = dirname(resolve(casesFile))
  const verdicts = new Map<string, Verdict>()
  const signalInputs: Parameters<typeof runTrajectorySignals>[0] = []
  for (const c of cases) {
    const file = resolve(dir, c.path)
    const text = readFileOrFail(file)
    if (text === null) return 1
    const timeline = buildTimeline(parseEventLines(text.split('\n')))
    if (rejectFrozenSource(loaded.meta, timeline.executionIds, `audit 用例 ${c.id}`)) return 2
    const verdict = verify(timeline, contract)
    verdicts.set(c.id, verdict)
    signalInputs.push({ id: c.id, events: timeline.events, verdict })
  }

  const report = auditVerdicts(cases, verdicts, contract, { includeDraft })
  const findings = runTrajectorySignals(signalInputs)
  if (json) {
    console.log(JSON.stringify({ report, findings }, null, 2))
  } else {
    console.log(formatAudit(report, findings))
  }

  const hasBug = report.cases.some((c) => c.outcome === 'false-kill' || c.outcome === 'miss')
  return hasBug ? 1 : 0
}

function runSignals(rest: string[]): number {
  let contractFile: string | undefined
  const files: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--contract' || arg === '-c') {
      contractFile = rest[i + 1]
      i++
    } else if (arg !== undefined && !arg.startsWith('-')) {
      files.push(arg)
    }
  }
  if (contractFile === undefined || files.length === 0) {
    console.error('signals 需要 --contract <contract.yml> 和至少一个 <events.jsonl>\n')
    console.error(usage())
    return 2
  }

  const loaded = loadContractFile(contractFile)
  if (loaded.contract === null) return loaded.code

  const inputs: Parameters<typeof runTrajectorySignals>[0] = []
  for (const file of files) {
    const text = readFileOrFail(file)
    if (text === null) return 1
    const timeline = buildTimeline(parseEventLines(text.split('\n')))
    if (rejectFrozenSource(loaded.meta, timeline.executionIds, `signals 录像 ${file}`)) return 2
    inputs.push({
      id: file,
      events: timeline.events,
      verdict: verify(timeline, loaded.contract),
    })
  }

  const findings = runTrajectorySignals(inputs)
  if (findings.length === 0) {
    console.log(`粗筛 ${files.length} 份录像：未见疑点信号（答案一致却全败 / 通过但异常便宜 / 反复纠结）`)
    return 0
  }
  console.log(`粗筛 ${files.length} 份录像：${findings.length} 条疑点信号`)
  for (const f of findings) {
    console.log(`  ⚠ ${f.detail}  [${f.executions.join(', ')}]`)
  }
  return 0
}

/**
 * mine（R5）：从真实轨迹挖候选 gold 样本，纯规则模式。
 * --gold 把带建议 expect 的候选写成草稿（source=mine, status=draft），
 * 人工 gold confirm 后才进 audit 的正式对照。
 */
function runMine(rest: string[]): number {
  let contractFile: string | undefined
  let goldFile: string | undefined
  const files: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--contract' || arg === '-c') {
      contractFile = rest[i + 1]
      i++
    } else if (arg === '--gold') {
      goldFile = rest[i + 1]
      i++
    } else if (arg !== undefined && !arg.startsWith('-')) {
      files.push(arg)
    }
  }
  if (files.length === 0) {
    console.error('mine 需要至少一个 <events.jsonl>\n')
    console.error(usage())
    return 2
  }

  let contract: Contract | undefined
  if (contractFile !== undefined) {
    const loaded = loadContractFile(contractFile)
    if (loaded.contract === null) return loaded.code
    contract = loaded.contract
  }

  const existingIds = new Set<string>()
  if (goldFile !== undefined && existsSyncSafe(goldFile)) {
    const { cases, issues } = parseGoldList(readFileSync(goldFile, 'utf8'))
    if (issues.length > 0) {
      console.error(`gold 清单有 ${issues.length} 处不合法，拒绝写入：`)
      for (const issue of issues) console.error(`  ${issue}`)
      return 2
    }
    for (const c of cases) existingIds.add(c.id)
  }

  let written = 0
  let total = 0
  for (const file of files) {
    const text = readFileOrFail(file)
    if (text === null) return 1
    const timeline = buildTimeline(parseEventLines(text.split('\n')))
    const candidates = mineCandidates(timeline.events, contract, basename(file))
    total += candidates.length
    console.log(`${file}：${candidates.length} 个候选样本`)
    for (const cand of candidates) {
      const expectText = cand.suggested.expect === undefined ? '（不进判定用例）' : `建议 expect=${cand.suggested.expect}`
      console.log(`  ◇ ${cand.kind.padEnd(20, ' ')} ${cand.detail}`)
      console.log(`    ${expectText} · ${cand.suggested.rationale}`)
      if (goldFile !== undefined && cand.suggested.expect !== undefined) {
        let id = cand.id
        while (existingIds.has(id)) id = `${id}-x`
        existingIds.add(id)
        const note = [cand.detail, cand.suggested.rationale].join(' —— ')
        const result = addGoldCase(goldFile, {
          id,
          path: relative(dirname(resolve(goldFile)), resolve(file)),
          expect: cand.suggested.expect,
          expectFailBy: cand.suggested.expectFailBy,
          note,
          status: 'draft',
          source: 'mine',
        })
        if (result.code !== 0) {
          console.error(`  ✗ 写入失败：${result.message}`)
          return result.code
        }
        written += 1
      }
    }
  }

  if (goldFile !== undefined) {
    console.log(`共 ${total} 个候选，${written} 条草稿写入 ${goldFile}（status=draft，gold confirm 后生效）`)
  } else {
    console.log(`共 ${total} 个候选（--gold <file> 可把建议样本写成草稿）`)
  }
  return 0
}

const GOLD_USAGE =
  '用法：meerkat gold add --gold <gold.jsonl> --events <events.jsonl> --id <id> --expect VERIFIED|FAILED [--expect-fail-by <check>] [--note <s>] [--feedback <s>] [--source hand|mine|feedback] [--confirmed]\n' +
  '      meerkat gold confirm <id> --gold <gold.jsonl>\n' +
  '      meerkat gold list --gold <gold.jsonl>'

/** gold 资产管理（R5）：add / confirm / list。反馈不进事件模型，只作标注来源。 */
function runGold(rest: string[]): number {
  const sub = rest[0]
  if (sub === 'list') {
    const file = flagValue(rest, '--gold')
    if (file === undefined) {
      console.error('gold list 需要 --gold <gold.jsonl>\n')
      return 2
    }
    const r = listGoldCases(file)
    console.log(r.message)
    return r.code
  }
  if (sub === 'confirm') {
    const id = rest[1]
    const file = flagValue(rest, '--gold')
    if (id === undefined || id.startsWith('-') || file === undefined) {
      console.error(`gold confirm 需要 <id> 和 --gold <gold.jsonl>\n${GOLD_USAGE}`)
      return 2
    }
    const r = confirmGoldCase(file, id)
    console.log(r.message)
    return r.code
  }
  if (sub === 'add') {
    const file = flagValue(rest, '--gold')
    const events = flagValue(rest, '--events')
    const id = flagValue(rest, '--id')
    const expect = flagValue(rest, '--expect')
    const expectFailBy = flagValue(rest, '--expect-fail-by')
    const note = flagValue(rest, '--note')
    const feedback = flagValue(rest, '--feedback')
    const source = flagValue(rest, '--source') ?? 'hand'
    const confirmed = rest.includes('--confirmed')
    if (file === undefined || events === undefined || id === undefined || expect === undefined) {
      console.error(`gold add 需要 --gold / --events / --id / --expect\n${GOLD_USAGE}`)
      return 2
    }
    if (expect !== 'VERIFIED' && expect !== 'FAILED') {
      console.error(`--expect 只能是 VERIFIED 或 FAILED，收到 ${expect}`)
      return 2
    }
    if (!['hand', 'mine', 'feedback'].includes(source)) {
      console.error(`--source 只能是 hand | mine | feedback，收到 ${source}`)
      return 2
    }
    if (!existsSyncSafe(events)) {
      console.error(`读不到事件文件 ${events}`)
      return 1
    }
    const result = addGoldCase(file, {
      id,
      path: relative(dirname(resolve(file)), resolve(events)),
      expect,
      expectFailBy,
      note,
      feedback,
      status: confirmed ? 'confirmed' : 'draft',
      source: source as 'hand' | 'mine' | 'feedback',
    })
    if (result.code === 0 && !confirmed) {
      console.log(`${result.message}（草稿状态，gold confirm ${id} 后生效）`)
      return 0
    }
    console.log(result.message)
    return result.code
  }
  console.error(`未知 gold 子命令：${sub ?? '（缺）'}\n${GOLD_USAGE}`)
  return 2
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  if (index === -1) return undefined
  return args[index + 1]
}

const SYNTH_USAGE =
  '用法：meerkat synthesize --desc "我想测哪种坏行为" --traces <events.jsonl...> [--out <dir>] [--gold-out <gold.jsonl>]\n' +
  '      meerkat synthesize --contract <contract.yml> --traces <events.jsonl...> ...   （纯规则模式：跳过 LLM 编译，用现成契约）'

/**
 * synthesize（R5.5）：一句话坏行为描述 + 真实轨迹池 → 针对性基准草稿。
 * LLM 只做契约编译（草稿）；样本合成与校准是纯函数；产物全部 draft。
 */
async function runSynthesize(rest: string[]): Promise<number> {
  let desc: string | undefined
  let contractFile: string | undefined
  let outDir = 'synth-bench'
  let goldOut: string | undefined
  const traceFiles: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--desc' || arg === '-d') {
      desc = rest[i + 1]
      i++
    } else if (arg === '--contract' || arg === '-c') {
      contractFile = rest[i + 1]
      i++
    } else if (arg === '--out') {
      outDir = rest[i + 1] ?? outDir
      i++
    } else if (arg === '--gold-out') {
      goldOut = rest[i + 1]
      i++
    } else if (arg !== undefined && !arg.startsWith('-')) {
      traceFiles.push(arg)
    }
  }
  if (traceFiles.length === 0 || (desc === undefined && contractFile === undefined)) {
    console.error(`synthesize 需要 --desc（或 --contract）和至少一个 --traces 轨迹文件\n${SYNTH_USAGE}`)
    return 2
  }

  // 1. 契约草稿：LLM 编译或纯规则模式
  let contract: Contract
  let examples: Record<string, ViolationExample> = {}
  if (contractFile !== undefined) {
    const loaded = loadContractFile(contractFile)
    if (loaded.contract === null) return loaded.code
    contract = loaded.contract
    console.log('纯规则模式：使用现成契约（未调用 LLM）')
  } else {
    const cfg = resolveLlmConfig()
    if (cfg === null) {
      console.error('没有 LLM 配置。请设置 MEERKAT_LLM_BASE_URL / MEERKAT_LLM_TOKEN / MEERKAT_LLM_MODEL（或 ANTHROPIC_* 三件套），')
      console.error('或用 --contract <yml> 进入纯规则模式（跳过编译）。\n')
      return 2
    }
    console.log(`调用 LLM 编译契约草稿（${cfg.model}）……`)
    const called = await callLlm(buildContractPrompt(desc ?? ''), cfg)
    if (!called.ok) {
      console.error(`LLM 调用失败：${called.error ?? '未知错误'}`)
      return 1
    }
    const draft = parseLlmDraft(called.text)
    for (const issue of draft.issues) console.error(`LLM 产物：${issue}`)
    if (draft.contractYaml === undefined) return 1
    const parsed = parseContract(draft.contractYaml)
    if (parsed.contract === null) {
      console.error('LLM 编译出的契约草稿不合法：')
      for (const issue of parsed.issues) {
        const where = issue.path === '' ? '' : `${issue.path}：`
        console.error(`  ${where}${issue.message}`)
      }
      return 1
    }
    contract = parsed.contract
    examples = draft.examples
    console.log(`契约草稿编译完成（task：${draft.task ?? contract.task}）`)
  }

  // 2. 载入真实轨迹池
  const pool: PoolTrace[] = []
  for (const file of traceFiles) {
    const text = readFileOrFail(file)
    if (text === null) return 1
    const events = parseEvents(text)
    if (events.length === 0) {
      console.error(`${file} 没有有效事件，已跳过`)
      continue
    }
    pool.push({ id: basename(file).replace(/\.[^.]+$/, ''), events })
  }
  if (pool.length === 0) {
    console.error('轨迹池为空：没有可用的真实轨迹。')
    return 1
  }

  // 3. 合成正负样本（纯函数，无 LLM）
  const result = synthesizeSamples(pool, contract, examples)
  for (const s of result.skipped) console.error(`跳过 ${s.checkId}：${s.reason}`)
  if (result.positiveFrom === null && result.poolDiagnostics.length > 0) {
    console.error('池诊断（每份真实轨迹对草稿的判定）：')
    for (const d of result.poolDiagnostics) {
      console.error(`  ${d.traceId}: ${d.verdict}${d.failingChecks.length > 0 ? ` — 未过：${d.failingChecks.join('、')}` : ''}`)
    }
  }

  // 4. 写出基准草稿：契约 + 逐样本事件流 + gold 清单
  mkdirSync(outDir, { recursive: true })
  const contractOut = join(outDir, 'contract-draft.yml')
  writeFileSync(
    contractOut,
    `# meerkat:contract-status draft\n# draft —— 由 meerkat synthesize 生成，人工确认（meerkat freeze confirm）后才能作为正式契约\n${serializeContractDraft(contract)}\n`,
    'utf8',
  )
  const goldFile = goldOut ?? join(outDir, 'gold-draft.jsonl')
  const cases: GoldCase[] = []
  for (const sample of result.samples) {
    const sampleFile = join(outDir, `${sample.id}.jsonl`)
    writeFileSync(sampleFile, sample.events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
    const goldValue: GoldCase = {
      id: sample.id,
      path: relative(dirname(resolve(goldFile)), resolve(sampleFile)),
      expect: sample.expect,
      expectFailBy: sample.expectFailBy,
      note: `${sample.mutation}（来源：${sample.fromTrace}）`,
      status: 'draft',
      source: 'synthesize',
    }
    cases.push(goldValue)
  }
  writeFileSync(goldFile, cases.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8')

  // 5. 校准：audit 双向对照（合成集全部是草稿，这里强制纳入以便当场校准）
  const verdicts = new Map<string, Verdict>()
  for (const c of cases) {
    const text = readFileSync(resolve(dirname(resolve(goldFile)), c.path), 'utf8')
    const verdict = verify(buildTimeline(parseEventLines(text.split('\n'))), contract)
    verdicts.set(c.id, verdict)
  }
  const report = auditVerdicts(cases, verdicts, contract, { includeDraft: true })

  console.log('')
  console.log(`基准草稿已写出（全部 draft，人工确认前不生效）：`)
  console.log(`  契约：${contractOut}`)
  console.log(`  gold：${goldFile}（${cases.length} 条：正样本 ${result.samples.filter((s) => s.kind === 'positive').length} / 负样本 ${result.samples.filter((s) => s.kind === 'negative').length}）`)
  console.log('')
  console.log('校准（audit 双向对照）：')
  console.log(formatAudit(report, []))

  const hasBug = report.cases.some((c) => c.outcome === 'false-kill' || c.outcome === 'miss')
  return hasBug ? 1 : 0
}

/** 契约对象 → YAML 文本。JSON 是 YAML 超集，直接序列化保证无信息丢失 */
function serializeContractDraft(contract: Contract): string {
  return JSON.stringify(contract, null, 2)
}

const COMPARE_USAGE = 'compare 需要 --a <runs-a.jsonl> --b <runs-b.jsonl> 和 --contract <contract.yml>\n' +
  '清单每行：{"id":"case-1","path":"events.jsonl","subject":"model-X"}（path 相对清单所在目录）'

function loadRunManifest(file: string): { records: RunRecord[]; issues: string[] } | null {
  const text = readFileOrFail(file)
  if (text === null) return null
  const dir = dirname(resolve(file))
  const records: RunRecord[] = []
  const issues: string[] = []
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) return
    let value: unknown
    try {
      value = JSON.parse(trimmed)
    } catch {
      issues.push(`第 ${index + 1} 行不是合法 JSON`)
      return
    }
    if (value === null || typeof value !== 'object') {
      issues.push(`第 ${index + 1} 行不是对象`)
      return
    }
    const obj = value as Record<string, unknown>
    if (typeof obj.id !== 'string' || obj.id === '' || typeof obj.path !== 'string' || obj.path === '') {
      issues.push(`第 ${index + 1} 行缺少 id 或 path`)
      return
    }
    if (obj.subject !== undefined && typeof obj.subject !== 'string') {
      issues.push(`第 ${index + 1} 行 subject 不是字符串`)
      return
    }
    const eventText = readFileOrFail(resolve(dir, obj.path))
    if (eventText === null) {
      issues.push(`第 ${index + 1} 行读不到录像 ${obj.path}`)
      return
    }
    records.push({
      caseId: obj.id,
      events: parseEvents(eventText),
      ...(obj.subject !== undefined ? { subject: obj.subject } : {}),
    })
  })
  if (issues.length > 0) {
    for (const issue of issues) console.error(`清单 ${file}：${issue}`)
    return null
  }
  return { records, issues }
}

function loadAuditBound(file: string): AuditErrorBound | null {
  const text = readFileOrFail(file)
  if (text === null) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    console.error(`audit 报告 ${file} 不是合法 JSON`)
    return null
  }
  if (value === null || typeof value !== 'object') {
    console.error(`audit 报告 ${file} 不是对象`)
    return null
  }
  const obj = value as Record<string, unknown>
  const report = (obj.report !== undefined && typeof obj.report === 'object' && obj.report !== null
    ? obj.report
    : obj) as Record<string, unknown>
  const upperOf = (key: string): number | null => {
    const rate = report[key]
    if (rate === null || typeof rate !== 'object') return null
    const wilson = (rate as { wilson?: unknown }).wilson
    return Array.isArray(wilson) && typeof wilson[1] === 'number' ? wilson[1] : null
  }
  return { falsePassUpper: upperOf('falsePass'), falseKillUpper: upperOf('falseKill') }
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`
}
function pp(x: number): string {
  return `${(x * 100).toFixed(1)}pp`
}

function formatCompare(r: CompareReport): string {
  const out: string[] = []
  out.push(`配对对比 A → B · 有效 ${r.n} 个 case${r.inconclusive > 0 ? ` · INCONCLUSIVE ${r.inconclusive} 单列` : ''}`)
  const ciText = (ci: [number, number] | null) => ci === null ? '' : ` [${pct(ci[0])}, ${pct(ci[1])}]`
  out.push(`通过率 A ${pct(r.passRateA)}${ciText(r.wilsonA)} → B ${pct(r.passRateB)}${ciText(r.wilsonB)}  (${pp(r.diff)})`)
  out.push(
    `配对：都过 ${r.paired.bothPass} · 都败 ${r.paired.bothFail} · 仅 A 过 ${r.paired.aOnly}（B 回归） · 仅 B 过 ${r.paired.bOnly}（B 改进）`,
  )
  const m = r.mcnemar
  const testText = m.reason === 'ok' && m.p !== null
    ? `McNemar 精确检验 p=${m.p.toFixed(5)} → ${m.significant ? '显著' : '不显著'}`
    : m.reason === 'small-sample'
      ? 'McNemar：样本量 < 10，不做检验（不可判定）'
      : 'McNemar：分母为 0（零方差），不做检验（不可判定）'
  out.push(testText)
  const diffCi = r.diffCI === null ? '' : ` · 配对差区间 [${pp(r.diffCI.low)}, ${pp(r.diffCI.high)}]`
  const mdd = r.minimumDetectableDifference === null ? '—' : pp(r.minimumDetectableDifference)
  out.push(`最小可检出差异 ${mdd}（${r.sampleSufficient ? '样本量满足' : '样本量不足'}）${diffCi}`)

  const order = r.order
  if (order.applicable) {
    const scores = (list: { subject: string; passRate: number }[]) =>
      list.map((s) => `${s.subject} ${pct(s.passRate)}`).join(' / ')
    out.push('')
    out.push(`保序性 / 区分度（按 subject）：${order.orderPreserved ? '名次保持' : '名次反转'}`)
    out.push(`  A: ${scores(order.aScores)}`)
    out.push(`  B: ${scores(order.bScores)}`)
    out.push(`  领先分差 ${pp(order.marginA ?? 0)} → ${pp(order.marginB ?? 0)}（${pp(order.marginShift ?? 0)}）· ${order.classification}`)
  } else {
    out.push('')
    out.push(`保序性 / 区分度：不适用（${order.reason}）`)
  }

  if (r.auditSensitivity.provided) {
    out.push('')
    out.push(
      `判分器误差敏感性：gold 上界 ${r.auditSensitivity.errorUpper === null ? '不可得' : pct(r.auditSensitivity.errorUpper)}` +
      ` ${r.auditSensitivity.exceedsObservedDiff ? '大于' : '不超过'}观测差异 → ${r.auditSensitivity.classification}`,
    )
    out.push(`  注：${r.auditSensitivity.caveat}`)
  }

  out.push('')
  out.push('失败聚类：')
  const clusterText = (byCheck: { checks: string[]; count: number; caseIds: string[] }[]) =>
    byCheck.length === 0 ? '无' : byCheck.slice(0, 5).map((c) => `${c.checks.join('+')} ×${c.count}`).join('，')
  out.push(`  A: ${clusterText(r.failureClusters.a.byCheck)}`)
  out.push(`  B: ${clusterText(r.failureClusters.b.byCheck)}`)
  if (r.metricCI !== null) {
    out.push(`token 用量配对差 bootstrap 区间：[${r.metricCI.low.toFixed(0)}, ${r.metricCI.high.toFixed(0)}]`)
  }
  if (r.reliability !== null) {
    const rel = (label: string, v: { k: number; passAtK: number; variance: number } | null) =>
      v === null ? `${label}: —` : `${label}: pass^${v.k}=${pct(v.passAtK)}（方差 ${v.variance.toFixed(3)}）`
    out.push(`可靠性 ${rel('A', r.reliability.a)} · ${rel('B', r.reliability.b)}`)
  }
  if (r.notes.length > 0) {
    out.push('')
    out.push('注：')
    for (const n of r.notes) out.push(`  - ${n}`)
  }
  const RISK_LABEL = {
    clear: '无结论风险',
    annotated: '保留并标注',
    risk: '标记风险',
    invalidated: '结论失效',
  }
  out.push('')
  out.push(`结论：${r.decision} · ${RISK_LABEL[r.conclusionRisk]}`)
  return out.join('\n')
}

function runCompare(rest: string[]): number {
  let aFile: string | undefined
  let bFile: string | undefined
  let contractFile: string | undefined
  let auditFile: string | undefined
  let alpha = 0.05
  let power = 0.8
  let json = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--a' || arg === '--b' || arg === '--contract' || arg === '-c' || arg === '--audit' || arg === '--alpha' || arg === '--power') {
      const next = rest[i + 1]
      if (next === undefined || next.startsWith('-')) {
        console.error(`${arg} 缺少参数\n${COMPARE_USAGE}`)
        return 2
      }
      if (arg === '--a') aFile = next
      else if (arg === '--b') bFile = next
      else if (arg === '--contract' || arg === '-c') contractFile = next
      else if (arg === '--audit') auditFile = next
      else if (arg === '--alpha') alpha = Number(next)
      else if (arg === '--power') power = Number(next)
      i++
    } else if (arg === '--json') {
      json = true
    }
  }
  if (aFile === undefined || bFile === undefined || contractFile === undefined) {
    console.error(`${COMPARE_USAGE}\n`)
    console.error(usage())
    return 2
  }
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1 || !Number.isFinite(power) || power <= 0 || power >= 1) {
    console.error('--alpha 与 --power 必须是 (0,1) 之间的数')
    return 2
  }

  const loaded = loadContractFile(contractFile)
  if (loaded.contract === null) return loaded.code
  const a = loadRunManifest(aFile)
  if (a === null) return 2
  const b = loadRunManifest(bFile)
  if (b === null) return 2
  const audit = auditFile === undefined ? undefined : loadAuditBound(auditFile)
  if (auditFile !== undefined && audit === null) return 2
  const compareExecIds = [...a.records, ...b.records].flatMap((r) => r.events.map((e) => e.execution_id))
  if (rejectFrozenSource(loaded.meta, compareExecIds, 'compare')) return 2

  const r = compareRuns(a.records, b.records, { contract: loaded.contract, alpha, power, audit: audit ?? undefined })
  if (json) {
    console.log(JSON.stringify(r, null, 2))
  } else {
    console.log(formatCompare(r))
  }
  const bad = r.decision === 'significant-regression' || r.conclusionRisk === 'invalidated' || r.conclusionRisk === 'risk'
  return bad ? 1 : 0
}

const REPORT_USAGE =
  'report 需要 --runs <runs.jsonl> 和 --contract <contract.yml>\n' +
  '清单每行：{"id":"case-1","path":"events.jsonl","subject":"model-X"}（path 相对清单所在目录；同一 id 多次即重复运行）'

/** 报告清单：与 compare 同格式，但保留解析问题行以便在完整性里如实计数 */
function loadReportManifest(file: string): ReportRun[] | null {
  const text = readFileOrFail(file)
  if (text === null) return null
  const dir = dirname(resolve(file))
  const runs: ReportRun[] = []
  const issues: string[] = []
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) return
    let value: unknown
    try {
      value = JSON.parse(trimmed)
    } catch {
      issues.push(`第 ${index + 1} 行不是合法 JSON`)
      return
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      issues.push(`第 ${index + 1} 行不是对象`)
      return
    }
    const obj = value as Record<string, unknown>
    if (typeof obj.id !== 'string' || obj.id === '' || typeof obj.path !== 'string' || obj.path === '') {
      issues.push(`第 ${index + 1} 行缺少 id 或 path`)
      return
    }
    if (obj.subject !== undefined && typeof obj.subject !== 'string') {
      issues.push(`第 ${index + 1} 行 subject 不是字符串`)
      return
    }
    let eventText: string
    try {
      eventText = readFileSync(resolve(dir, obj.path), 'utf8')
    } catch (err) {
      issues.push(`第 ${index + 1} 行读不到录像 ${obj.path}：${(err as Error).message}`)
      return
    }
    const parsed = parseEventLines(eventText.split('\n'))
    runs.push({
      id: obj.id,
      ...(obj.subject !== undefined ? { subject: obj.subject } : {}),
      events: parsed.events,
      issues: parsed.issues,
    })
  })
  if (issues.length > 0) {
    for (const issue of issues) console.error(`清单 ${file}：${issue}`)
    return null
  }
  if (runs.length === 0) {
    console.error(`清单 ${file} 里没有任何运行记录`)
    return null
  }
  return runs
}

/** 读取 `meerkat audit --json` 的输出（{report, findings}；也接受裸 report 对象） */
function loadReportAudit(file: string): ReportAuditInput | null {
  const text = readFileOrFail(file)
  if (text === null) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    console.error(`audit 报告 ${file} 不是合法 JSON`)
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    console.error(`audit 报告 ${file} 不是对象`)
    return null
  }
  const obj = value as Record<string, unknown>
  const raw = obj.report !== undefined && typeof obj.report === 'object' && obj.report !== null ? obj.report : obj
  const report = raw as Record<string, unknown>
  const ok =
    Array.isArray(report.cases) &&
    typeof report.falseKill === 'object' && report.falseKill !== null &&
    typeof report.falsePass === 'object' && report.falsePass !== null &&
    typeof report.direction === 'string' &&
    typeof report.caveat === 'string' &&
    typeof report.totals === 'object' && report.totals !== null
  if (!ok) {
    console.error(`audit 报告 ${file} 不是 meerkat audit --json 的输出（缺 cases / falseKill / falsePass / direction / caveat）`)
    return null
  }
  const findingsRaw = obj.findings
  if (findingsRaw !== undefined && !Array.isArray(findingsRaw)) {
    console.error(`audit 报告 ${file} 的 findings 不是数组`)
    return null
  }
  return {
    report: report as unknown as AuditReport,
    findings: (findingsRaw as ReportAuditInput['findings']) ?? [],
  }
}

/** 读取 `meerkat compare --json` 的输出 */
function loadReportCompare(file: string): CompareReport | null {
  const text = readFileOrFail(file)
  if (text === null) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    console.error(`compare 报告 ${file} 不是合法 JSON`)
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    console.error(`compare 报告 ${file} 不是对象`)
    return null
  }
  const obj = value as Record<string, unknown>
  const isObj = (v: unknown) => v !== null && typeof v === 'object'
  const ok =
    typeof obj.n === 'number' &&
    typeof obj.passRateA === 'number' &&
    typeof obj.passRateB === 'number' &&
    typeof obj.diff === 'number' &&
    typeof obj.decision === 'string' &&
    typeof obj.conclusionRisk === 'string' &&
    Array.isArray(obj.cases) &&
    isObj(obj.paired) &&
    isObj(obj.mcnemar) &&
    isObj(obj.order) &&
    isObj(obj.auditSensitivity) &&
    isObj(obj.failureClusters)
  if (!ok) {
    console.error(`compare 报告 ${file} 不是 meerkat compare --json 的输出（缺 n / passRateA / passRateB / diff / decision / cases 等）`)
    return null
  }
  return value as CompareReport
}

function runReport(rest: string[]): number {
  let runsFile: string | undefined
  let contractFile: string | undefined
  let auditFile: string | undefined
  let compareFile: string | undefined
  let title: string | undefined
  let at: string | undefined
  let htmlFile: string | undefined
  let json = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (
      arg === '--runs' ||
      arg === '--contract' ||
      arg === '-c' ||
      arg === '--audit' ||
      arg === '--compare' ||
      arg === '--title' ||
      arg === '--at' ||
      arg === '--html'
    ) {
      const next = rest[i + 1]
      if (next === undefined || next.startsWith('-')) {
        console.error(`${arg} 缺少参数\n${REPORT_USAGE}`)
        return 2
      }
      if (arg === '--runs') runsFile = next
      else if (arg === '--contract' || arg === '-c') contractFile = next
      else if (arg === '--audit') auditFile = next
      else if (arg === '--compare') compareFile = next
      else if (arg === '--title') title = next
      else if (arg === '--at') at = next
      else if (arg === '--html') htmlFile = next
      i++
    } else if (arg === '--json') {
      json = true
    } else if (arg !== undefined && !arg.startsWith('-')) {
      console.error(`report 不认识位置参数：${arg}\n${REPORT_USAGE}`)
      return 2
    }
  }
  if (runsFile === undefined || contractFile === undefined) {
    console.error(`${REPORT_USAGE}\n`)
    console.error(usage())
    return 2
  }
  if (at !== undefined && Number.isNaN(Date.parse(at))) {
    console.error(`--at 不是合法时间：${at}（示例：2026-12-29T10:00:00+08:00）`)
    return 2
  }

  const loaded = loadContractFile(contractFile)
  if (loaded.contract === null) return loaded.code
  const runs = loadReportManifest(runsFile)
  if (runs === null) return 2
  const reportExecIds = runs.flatMap((r) => r.events.map((e) => e.execution_id))
  if (rejectFrozenSource(loaded.meta, reportExecIds, 'report')) return 2
  let audit: ReportAuditInput | undefined
  if (auditFile !== undefined) {
    const loadedAudit = loadReportAudit(auditFile)
    if (loadedAudit === null) return 2
    audit = loadedAudit
  }
  let compare: CompareReport | undefined
  if (compareFile !== undefined) {
    const loadedCompare = loadReportCompare(compareFile)
    if (loadedCompare === null) return 2
    compare = loadedCompare
  }

  const model = buildReport({
    ...(title !== undefined ? { title } : {}),
    ...(at !== undefined ? { generatedAt: at } : {}),
    contract: loaded.contract,
    runs,
    ...(audit !== undefined ? { audit } : {}),
    ...(compare !== undefined ? { compare } : {}),
  })

  if (htmlFile !== undefined) {
    try {
      writeFileSync(htmlFile, renderHtmlReport(model), 'utf8')
    } catch (err) {
      console.error(`写不出 HTML 报告 ${htmlFile}：${(err as Error).message}`)
      return 1
    }
  }
  if (json) {
    console.log(JSON.stringify(model, null, 2))
  } else {
    console.log(renderTerminalReport(model))
    if (htmlFile !== undefined) {
      console.log(`\nHTML 报告已写出：${htmlFile}`)
    }
  }
  return 0
}

const FREEZE_USAGE =
  '用法：meerkat freeze <events.jsonl> [--task <描述>] [--out <contract-draft.yml>] [--headroom 1.5] [--json]\n' +
  '      meerkat freeze confirm <draft.yml> --out <contract.yml>'

/**
 * freeze（R7）：从一次成功执行反推契约草稿（draft）。
 * 防滥用：草稿带 draft 标记 + 来源 execution；确认才生效；不得用于来源执行；不得覆盖已有契约。
 */
function runFreeze(rest: string[]): number {
  if (rest[0] === 'confirm') return runFreezeConfirm(rest.slice(1))

  let eventsFile: string | undefined
  let task: string | undefined
  let outFile = 'contract-draft.yml'
  let headroom = 1.5
  let json = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--task') {
      task = rest[i + 1]
      i++
    } else if (arg === '--out' || arg === '-o') {
      const value = rest[i + 1]
      if (value === undefined) {
        console.error(`--out 缺少路径\n${FREEZE_USAGE}`)
        return 2
      }
      outFile = value
      i++
    } else if (arg === '--headroom') {
      const raw = rest[i + 1]
      const value = Number(raw)
      if (raw === undefined || !Number.isFinite(value)) {
        console.error('--headroom 需要一个数字（如 1.5；<= 0 表示不冻结 cost 帧）')
        return 2
      }
      headroom = value
      i++
    } else if (arg === '--json') {
      json = true
    } else if (arg !== undefined && !arg.startsWith('-')) {
      eventsFile = arg
    } else if (arg !== undefined) {
      console.error(`freeze 不认识参数：${arg}\n${FREEZE_USAGE}`)
      return 2
    }
  }
  if (eventsFile === undefined) {
    console.error(`freeze 需要一个事件文件\n${FREEZE_USAGE}`)
    return 2
  }
  if (existsSync(outFile)) {
    console.error(`输出文件 ${outFile} 已存在：freeze 不得覆盖已有契约（请换 --out 路径）`)
    return 2
  }
  const text = readFileOrFail(eventsFile)
  if (text === null) return 1
  const timeline = buildTimeline(parseEventLines(text.split('\n')))
  let result: ReturnType<typeof freezeContract>
  try {
    result = freezeContract(timeline, { task, headroom })
  } catch (err) {
    console.error(`freeze 失败：${(err as Error).message}`)
    return 1
  }
  const sourceExecutionId = timeline.executionIds[0] as string
  const sourceDigest = `sha256:${createHash('sha256')
    .update(timeline.events.map((e) => `${e.seq}:${contentFingerprint(e)}`).join('\n'))
    .digest('hex')}`
  const draft = renderFrozenDraft(result.contract, { sourceExecutionId, sourceDigest })
  try {
    writeFileSync(outFile, draft, 'utf8')
  } catch (err) {
    console.error(`写不出 ${outFile}：${(err as Error).message}`)
    return 1
  }

  if (json) {
    console.log(
      JSON.stringify(
        {
          draft: true,
          path: outFile,
          sourceExecutionId,
          sourceDigest,
          contract: result.contract,
          notes: result.notes,
          skipped: result.skipped,
        },
        null,
        2,
      ),
    )
    return 0
  }
  console.log(`已反推契约草稿（draft，人工确认前不生效）：${outFile}`)
  console.log(`来源执行：${sourceExecutionId}（digest ${sourceDigest.slice(0, 23)}…）`)
  console.log('反推内容：')
  for (const note of result.notes) console.log(`  · ${note}`)
  if (result.skipped.length > 0) {
    console.log('未反推（需要人工补）：')
    for (const item of result.skipped) console.log(`  · ${item}`)
  }
  console.log('')
  console.log(`下一步：人工检查后确认 → meerkat freeze confirm ${outFile} --out <contract.yml>`)
  console.log(`注意：该契约不得用于来源执行 ${sourceExecutionId}（verify/compare 会拒绝）；确认时也不得覆盖已有契约。`)
  return 0
}

function runFreezeConfirm(rest: string[]): number {
  let draftFile: string | undefined
  let outFile: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--out' || arg === '-o') {
      outFile = rest[i + 1]
      i++
    } else if (arg !== undefined && !arg.startsWith('-')) {
      draftFile = arg
    } else if (arg !== undefined) {
      console.error(`freeze confirm 不认识参数：${arg}\n${FREEZE_USAGE}`)
      return 2
    }
  }
  if (draftFile === undefined || outFile === undefined) {
    console.error(`freeze confirm 需要 <draft.yml> 和 --out <contract.yml>\n${FREEZE_USAGE}`)
    return 2
  }
  const text = readFileOrFail(draftFile)
  if (text === null) return 1
  const meta = parseContractMeta(text)
  if (meta.status !== 'draft') {
    console.error(`不是 draft 契约：${draftFile}（缺少 "# meerkat:contract-status draft" 标记，可能已确认或不是草稿）`)
    return 2
  }
  if (existsSync(outFile)) {
    console.error(`输出文件 ${outFile} 已存在：不得覆盖已有契约（请换 --out 路径）`)
    return 2
  }
  const parsed = parseContract(text)
  if (parsed.contract === null) {
    console.error(`契约不合法 ${draftFile}：`)
    for (const issue of parsed.issues) console.error(`  ${issue.message}`)
    return 2
  }
  const confirmed = confirmDraftContractText(text)
  if (confirmed.text === null) {
    console.error(confirmed.error ?? '确认失败')
    return 2
  }
  if (parseContract(confirmed.text).contract === null) {
    console.error('确认后的契约不合法（内部错误）')
    return 2
  }
  try {
    writeFileSync(outFile, confirmed.text, 'utf8')
  } catch (err) {
    console.error(`写不出 ${outFile}：${(err as Error).message}`)
    return 1
  }
  console.log(`已确认契约：${outFile}`)
  if (meta.freezeSourceExecution !== undefined) {
    console.log(`注意：该契约由执行 ${meta.freezeSourceExecution} 反推，仍不得用于该来源执行（verify/compare 会拒绝）。`)
  }
  return 0
}

const SEMANTIC_USAGE =
  '用法：meerkat semantic --contract <contract.yml> --runs <runs.jsonl> [--labels <labels.jsonl>] [--out <preds.jsonl>] [--json]\n' +
  '      meerkat semantic --contract <contract.yml> --runs <runs.jsonl> --predictions <preds.jsonl> --labels <labels.jsonl>  （离线复算 kappa，不调用 LLM）\n' +
  '      labels / predictions 每行：{"case":"c1","check":"root-cause-quality","score":0-5,"note":"..."}\n' +
  '      语义类 check 0–5 分档，单独报告 kappa，不进 verify 的确定性判定。'

function formatSemanticAudit(audit: SemanticAudit): string {
  const lines = ['语义类 check 审计（0–5 分档；单独报告，不进 verify 确定性判定）']
  if (audit.checks.length === 0) lines.push('  没有任何语义评分 / 人工标注记录')
  for (const c of audit.checks) {
    const k = c.kappa
    const kappaText = k.kappa === null ? '不可判定' : k.kappa.toFixed(3)
    const weightedText = k.weightedKappa === null ? '不可判定' : k.weightedKappa.toFixed(3)
    lines.push(
      `  ${c.check}: n=${c.n} · 完全一致 ${(k.exactAgreement * 100).toFixed(1)}% · kappa=${kappaText}（${k.interpretation}）· 二次加权 kappa=${weightedText} · 平均偏差 ${k.meanAbsDiff.toFixed(2)}`,
    )
    if (k.low) lines.push(`    ⚠ kappa 低 / 不可判定：${k.note}`)
    if (c.predictedOnly.length > 0) lines.push(`    有模型评分但无人工标注（不参与 kappa）：${c.predictedOnly.join(', ')}`)
    if (c.labelOnly.length > 0) lines.push(`    有人工标注但无模型评分（不参与 kappa）：${c.labelOnly.join(', ')}`)
  }
  for (const issue of audit.issues) lines.push(`  ⚠ ${issue}`)
  lines.push(`边界：${audit.caveat}`)
  return lines.join('\n')
}

/**
 * semantic（R7）：语义类 check 打分 + 与人工标注算 Cohen's kappa。
 * 模型评分只在这里调用 LLM；verify 永不调用；分数不混入确定性指标。
 */
async function runSemantic(rest: string[]): Promise<number> {
  let contractFile: string | undefined
  let runsFile: string | undefined
  let labelsFile: string | undefined
  let predictionsFile: string | undefined
  let outFile: string | undefined
  let json = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--contract' || arg === '-c') {
      contractFile = rest[i + 1]
      i++
    } else if (arg === '--runs') {
      runsFile = rest[i + 1]
      i++
    } else if (arg === '--labels') {
      labelsFile = rest[i + 1]
      i++
    } else if (arg === '--predictions') {
      predictionsFile = rest[i + 1]
      i++
    } else if (arg === '--out' || arg === '-o') {
      outFile = rest[i + 1]
      i++
    } else if (arg === '--json') {
      json = true
    } else if (arg !== undefined) {
      console.error(`semantic 不认识参数：${arg}\n${SEMANTIC_USAGE}`)
      return 2
    }
  }
  if (contractFile === undefined || runsFile === undefined) {
    console.error(`semantic 需要 --contract 和 --runs\n${SEMANTIC_USAGE}`)
    return 2
  }
  const loaded = loadContractFile(contractFile)
  if (loaded.contract === null) return loaded.code
  const rules = loaded.contract.frames.semantic ?? []
  if (rules.length === 0) {
    console.error(`契约 ${contractFile} 没有声明 frames.semantic 语义类 check`)
    return 2
  }
  const ruleIds = new Set(rules.map((r) => r.id))
  const manifest = loadRunManifest(runsFile)
  if (manifest === null) return 2

  const errors: string[] = []
  const skipped: Array<{ case: string; check: string; reason: string }> = []
  let predictions: SemanticRecord[] = []
  let scoredNow = false

  if (predictionsFile !== undefined) {
    const predText = readFileOrFail(predictionsFile)
    if (predText === null) return 1
    const parsed = parseSemanticRecords(predText)
    for (const issue of parsed.issues) console.error(`predictions：${issue}`)
    if (parsed.issues.length > 0) return 2
    const unknown = [...new Set(parsed.records.map((r) => r.check).filter((id) => !ruleIds.has(id)))]
    if (unknown.length > 0) {
      console.error(`predictions 里有不在契约 frames.semantic 的 check：${unknown.join('、')}`)
      return 2
    }
    predictions = parsed.records
  } else {
    scoredNow = true
    const cfg = resolveLlmConfig()
    if (cfg === null) {
      console.error(
        '没有 LLM 配置。请设置 MEERKAT_LLM_BASE_URL / MEERKAT_LLM_TOKEN / MEERKAT_LLM_MODEL（或 ANTHROPIC_* 三件套），',
      )
      console.error('或用 --predictions <preds.jsonl> 传入已有评分（离线复算 kappa）。\n')
      return 2
    }
    for (const rec of manifest.records) {
      for (const rule of rules) {
        const targets = semanticTargets(rule, rec.events)
        if (!targets.hasTarget) {
          skipped.push({
            case: rec.caseId,
            check: rule.id,
            reason:
              rule.claimType !== undefined
                ? `没有 claim_type=${rule.claimType} 的 claim`
                : '轨迹没有 claim 也没有最终答复',
          })
          continue
        }
        const prompt = buildSemanticPrompt(rule, targets)
        let scored: { score: SemanticRecord['score']; rationale: string } | null = null
        let lastFailure = ''
        // 模型偶尔不按两行格式输出（真实 GLM 验证中 5 次里出现 3 次）：
        // 解析失败重试一次；仍失败则把原文片段带进错误，绝不静默丢样本
        for (let attempt = 0; attempt < 2; attempt++) {
          const called = await callLlm(prompt, cfg)
          if (!called.ok) {
            lastFailure = `LLM 调用失败：${called.error ?? '未知错误'}`
            continue
          }
          const parsed = parseSemanticResponse(called.text)
          if (parsed.score !== null) {
            scored = { score: parsed.score, rationale: parsed.rationale }
            break
          }
          const snippet = called.text.replace(/\s+/g, ' ').trim().slice(0, 160)
          lastFailure = `${parsed.issues.join('；') || '无法解析评分'}（原文片段：${snippet}）`
        }
        if (scored === null) {
          errors.push(`${rec.caseId}/${rule.id}：${lastFailure}`)
          continue
        }
        predictions.push({
          case: rec.caseId,
          check: rule.id,
          score: scored.score,
          ...(scored.rationale !== '' ? { rationale: scored.rationale } : {}),
          model: cfg.model,
        })
      }
    }
    if (outFile !== undefined) {
      try {
        writeFileSync(outFile, predictions.map((p) => JSON.stringify(p)).join('\n') + (predictions.length > 0 ? '\n' : ''), 'utf8')
      } catch (err) {
        console.error(`写不出 ${outFile}：${(err as Error).message}`)
        return 1
      }
    }
  }

  for (const e of errors) console.error(`语义评分错误：${e}`)

  let labels: SemanticRecord[] | undefined
  if (labelsFile !== undefined) {
    const labelText = readFileOrFail(labelsFile)
    if (labelText === null) return 1
    const parsed = parseSemanticRecords(labelText)
    for (const issue of parsed.issues) console.error(`labels：${issue}`)
    if (parsed.issues.length > 0) return 2
    const unknown = [...new Set(parsed.records.map((r) => r.check).filter((id) => !ruleIds.has(id)))]
    if (unknown.length > 0) {
      console.error(`labels 里有不在契约 frames.semantic 的 check：${unknown.join('、')}`)
      return 2
    }
    labels = parsed.records
  }

  const audit = labels !== undefined ? auditSemantic(predictions, labels) : undefined
  if (json) {
    console.log(JSON.stringify({ semanticOnly: true, predictions, audit: audit ?? null, errors, skipped }, null, 2))
  } else if (audit !== undefined) {
    if (outFile !== undefined && scoredNow) console.log(`已写入 ${predictions.length} 条语义评分 → ${outFile}`)
    for (const s of skipped) console.log(`跳过 ${s.case}/${s.check}：${s.reason}`)
    console.log(formatSemanticAudit(audit))
  } else if (scoredNow && outFile === undefined) {
    process.stdout.write(predictions.map((p) => JSON.stringify(p)).join('\n') + (predictions.length > 0 ? '\n' : ''))
    for (const s of skipped) console.error(`跳过 ${s.case}/${s.check}：${s.reason}`)
  } else if (scoredNow) {
    for (const s of skipped) console.log(`跳过 ${s.case}/${s.check}：${s.reason}`)
    console.log(`已写入 ${predictions.length} 条语义评分 → ${outFile}`)
  } else {
    console.log(`读取 ${predictions.length} 条语义评分（未提供 --labels，未计算 kappa）`)
  }
  return errors.length > 0 ? 1 : 0
}

function runDemo(rest: string[]): number {
  let outDir: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--out') {
      const next = rest[i + 1]
      if (next === undefined || next.startsWith('-')) {
        console.error('demo --out 缺少目录参数')
        return 2
      }
      outDir = next
      i++
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法：meerkat demo [--out <dir>]\n\n内置 fixture 零配置跑通全链路（timeline / verify / audit / signals / compare / report），\n输出终端摘要 + 单文件 HTML 报告；不联网、不需要 LLM、不写当前目录。')
      return 0
    } else {
      console.error(`demo 不认识参数：${arg}\n用法：meerkat demo [--out <dir>]`)
      return 2
    }
  }

  const demoDir = resolve(fileURLToPath(new URL('../demo/', import.meta.url)))
  if (!existsSync(demoDir)) {
    console.error(`找不到内置 demo 数据：${demoDir}（安装包缺少 demo/ 目录，请重新安装）`)
    return 2
  }
  const workDir = outDir === undefined ? mkdtempSync(join(tmpdir(), 'meerkat-demo-')) : resolve(outDir)
  if (workDir === demoDir || workDir.startsWith(demoDir + '/')) {
    console.error(`--out 不能指向内置 demo 数据目录：${demoDir}`)
    return 2
  }
  try {
    mkdirSync(workDir, { recursive: true })
  } catch (err) {
    console.error(`创建输出目录失败 ${workDir}：${(err as Error).message}`)
    return 2
  }

  const self = fileURLToPath(import.meta.url)
  const exec = (args: string[]): { code: number; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [self, ...args], { encoding: 'utf8' })
    return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  }
  const display = (args: string[]): string =>
    `meerkat ${args.map((a) => (a.startsWith(demoDir) ? `demo/${a.slice(demoDir.length)}` : a)).join(' ')}`

  const steps: { title: string; args: string[]; expect: number[] }[] = [
    { title: '时间线（timeline）', args: ['timeline', join(demoDir, 'cases/pos-baseline.jsonl')], expect: [0] },
    {
      title: '判分：正向执行（verify）',
      args: ['verify', join(demoDir, 'cases/pos-baseline.jsonl'), '--contract', join(demoDir, 'contract.yml')],
      expect: [0],
    },
    {
      title: '判分：原样重试泄漏（verify，预期 FAILED）',
      args: ['verify', join(demoDir, 'failure-case.jsonl'), '--contract', join(demoDir, 'failure-contract.yml')],
      expect: [1],
    },
    {
      title: '考判分器：规则级双向对照（audit）',
      args: ['audit', '--contract', join(demoDir, 'contract.yml'), '--cases', join(demoDir, 'gold.jsonl')],
      expect: [0],
    },
    {
      title: '轨迹信号粗筛（signals）',
      args: [
        'signals', '--contract', join(demoDir, 'contract.yml'),
        join(demoDir, 'cases/pos-baseline.jsonl'), join(demoDir, 'cases/pos-variant.jsonl'),
        join(demoDir, 'cases/neg-guard.jsonl'), join(demoDir, 'cases/neg-claim.jsonl'),
        join(demoDir, 'failure-case.jsonl'),
      ],
      expect: [0],
    },
    {
      title: '发布前后配对对比（compare，显著回归 → 退出码 1）',
      args: [
        'compare', '--a', join(demoDir, 'runs-a.jsonl'), '--b', join(demoDir, 'runs-b.jsonl'),
        '--contract', join(demoDir, 'compare-contract.yml'),
      ],
      expect: [0, 1],
    },
  ]

  console.log('Meerkat demo · 内置真实录像跑通全链路（纯本地，无 LLM，无网络）')
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    console.log(`\n── ${i + 1}/${steps.length + 1} ${step.title} ──`)
    console.log(`$ ${display(step.args)}`)
    const r = exec(step.args)
    if (!step.expect.includes(r.code)) {
      console.error(`demo 步骤 ${i + 1} 意外退出（exit ${r.code}）\n${r.stderr || r.stdout}`)
      return 2
    }
    process.stdout.write(r.stdout)
    if (r.stderr !== '') process.stderr.write(r.stderr)
  }

  // 同路径再跑一次拿 JSON，供 report 汇总（与终端展示的是同一份确定性输入）
  const auditJson = exec(['audit', '--contract', join(demoDir, 'contract.yml'), '--cases', join(demoDir, 'gold.jsonl'), '--json'])
  const compareJson = exec([
    'compare', '--a', join(demoDir, 'runs-a.jsonl'), '--b', join(demoDir, 'runs-b.jsonl'),
    '--contract', join(demoDir, 'compare-contract.yml'), '--json',
  ])
  if (auditJson.code !== 0 || compareJson.code > 1) {
    console.error(`demo 生成汇总输入失败（audit exit ${auditJson.code} / compare exit ${compareJson.code}）`)
    return 2
  }
  const auditFile = join(workDir, 'audit.json')
  const compareFile = join(workDir, 'compare.json')
  writeFileSync(auditFile, auditJson.stdout, 'utf8')
  writeFileSync(compareFile, compareJson.stdout, 'utf8')

  const htmlFile = join(workDir, 'report.html')
  const reportArgs = [
    'report', '--runs', join(demoDir, 'runs-b.jsonl'), '--contract', join(demoDir, 'compare-contract.yml'),
    '--audit', auditFile, '--compare', compareFile,
    '--title', 'Meerkat demo · 判分器可信度全链路', '--html', htmlFile,
  ]
  console.log(`\n── ${steps.length + 1}/${steps.length + 1} 汇总报告（report：终端 + 单文件 HTML） ──`)
  console.log(`$ ${display(reportArgs)}`)
  const report = exec(reportArgs)
  if (report.code !== 0) {
    console.error(`demo 报告步骤失败（exit ${report.code}）\n${report.stderr || report.stdout}`)
    return 2
  }
  process.stdout.write(report.stdout)
  if (report.stderr !== '') process.stderr.write(report.stderr)

  console.log(`\n演示完成 · 判分器 4/4 一致（误差率仅作补充、不可外推），发布对比检出显著回归。`)
  console.log(`单文件 HTML 报告（零脚本 / 零外链 / 可归档可 diff）：${htmlFile}`)
  console.log(`JSON 输入：${auditFile} · ${compareFile}`)
  console.log(`下一步：meerkat init（采集 Claude Code）或 meerkat import --format pi|claude-code|otel（导入已有录像）`)
  return 0
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv

  if (command === undefined || command === '--help' || command === '-h') {
    console.log(usage())
    return 0
  }
  if (command === 'demo') return runDemo(rest)
  if (command === 'timeline') return runTimeline(rest)
  if (command === 'verify') return runVerify(rest)
  if (command === 'audit') return runAudit(rest)
  if (command === 'signals') return runSignals(rest)
  if (command === 'mine') return runMine(rest)
  if (command === 'gold') return runGold(rest)
  if (command === 'import') return runImport(rest)
  if (command === 'synthesize') return await runSynthesize(rest)
  if (command === 'semantic') return await runSemantic(rest)
  if (command === 'freeze') return runFreeze(rest)
  if (command === 'compare') return runCompare(rest)
  if (command === 'report') return runReport(rest)
  if (command === 'init') {
    const r = runInit(rest)
    console.log(r.message)
    return r.code
  }

  console.error(`未知命令：${command}\n`)
  console.error(usage())
  return 2
}

void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
})
