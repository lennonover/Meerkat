#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { parseContract } from '@meerkat/contracts'
import {
  buildTimeline,
  parseEventLines,
  verify,
  type CheckResult,
  type Event,
  type Timeline,
  type Verdict,
} from '@meerkat/core'
import { DEFAULT_REDACT_RULES, importClaudeCode, importPiSession, type ImportResult } from '@meerkat/formats'
import { runInit } from './init.js'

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
    '  meerkat timeline <events.jsonl>                            读取事件流，去重排序并打印时间线',
    '  meerkat verify <events.jsonl> --contract <contract.yml>    按契约判定单次执行',
    '  meerkat import <raw> --format pi|claude-code [-o <events.jsonl>] [--transcript <file>]',
    '                  [--max-output-chars N] [--retain-raw] [--redact] [--redact-rules <rules.json>] [--contract <contract.yml>]',
    '                                                             把真实录像导成 Meerkat 事件流（默认打印到 stdout）',
    '                  默认 output 超 4096 字符只存 digest + 摘要；--retain-raw 或契约 retainRawContent: true 保留原文',
    '                  --redact 用内置规则脱敏（builtin-v1）；--redact-rules 用自定义规则并记录其版本',
    '  meerkat init [--user] [--uninstall]                         合并写 / 移除 Claude Code 的采集 hook（默认项目级 .claude/settings.json）',
    '',
    'verify 退出码：0 = VERIFIED 或 PARTIAL；1 = FAILED 或 INCONCLUSIVE；2 = 用法 / 输入错误',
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

  const contractText = readFileOrFail(contractFile)
  if (contractText === null) return 1
  const parsed = parseContract(contractText)
  if (parsed.contract === null) {
    console.error(`契约不合法 ${contractFile}：`)
    for (const issue of parsed.issues) {
      const where = issue.path === '' ? '' : `${issue.path}：`
      const line = issue.line === undefined ? '' : `line ${issue.line} — `
      console.error(`  ${line}${where}${issue.message}`)
    }
    return 2
  }

  const eventsText = readFileOrFail(eventsFile)
  if (eventsText === null) return 1

  const timeline = buildTimeline(parseEventLines(eventsText.split('\n')))
  const verdict = verify(timeline, parsed.contract)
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
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--format' || arg === '-f') {
      format = rest[i + 1]
      i++
    } else if (arg === '-o' || arg === '--out') {
      outFile = rest[i + 1]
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
  if (rawFile === undefined || (format !== 'pi' && format !== 'claude-code')) {
    console.error('import 需要 <raw> 和 --format pi|claude-code\n')
    console.error(usage())
    return 2
  }

  // R2.5：默认对大 output 摘要化（4096 字符）；--retain-raw 或契约 retainRawContent 保留原文
  let contractRetainRaw = false
  if (contractFile !== undefined) {
    const contractText = readFileOrFail(contractFile)
    if (contractText === null) return 1
    const parsed = parseContract(contractText)
    if (parsed.contract === null) {
      console.error(`契约不合法 ${contractFile}：`)
      for (const issue of parsed.issues) console.error(`  ${issue.message}`)
      return 2
    }
    contractRetainRaw = parsed.contract.retainRawContent === true
  }
  const effectiveMaxChars = retainRaw || contractRetainRaw ? undefined : (maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS)

  let redactRules: import('@meerkat/formats').RedactionRules | undefined
  if (redactRulesFile !== undefined) {
    const rulesText = readFileOrFail(redactRulesFile)
    if (rulesText === null) return 1
    try {
      const value: unknown = JSON.parse(rulesText)
      if (value !== null && typeof value === 'object') {
        const obj = value as { version?: unknown; rules?: unknown }
        if (typeof obj.version === 'string' && Array.isArray(obj.rules)) {
          redactRules = value as import('@meerkat/formats').RedactionRules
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

function main(argv: string[]): number {
  const [command, ...rest] = argv

  if (command === undefined || command === '--help' || command === '-h') {
    console.log(usage())
    return 0
  }
  if (command === 'timeline') return runTimeline(rest)
  if (command === 'verify') return runVerify(rest)
  if (command === 'import') return runImport(rest)
  if (command === 'init') {
    const r = runInit(rest)
    console.log(r.message)
    return r.code
  }

  console.error(`未知命令：${command}\n`)
  console.error(usage())
  return 2
}

process.exitCode = main(process.argv.slice(2))
