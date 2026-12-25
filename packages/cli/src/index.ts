#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { buildTimeline, parseEventLines, type Event, type Timeline } from '@meerkat/core'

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

function usage(): string {
  return [
    'meerkat — 给 Agent 打分，并且告诉你这个分可不可信',
    '',
    '用法：',
    '  meerkat timeline <events.jsonl>   读取事件流，去重排序并打印时间线',
  ].join('\n')
}

function main(argv: string[]): number {
  const [command, ...rest] = argv

  if (command === undefined || command === '--help' || command === '-h') {
    console.log(usage())
    return 0
  }

  if (command !== 'timeline') {
    console.error(`未知命令：${command}\n`)
    console.error(usage())
    return 2
  }

  const file = rest[0]
  if (file === undefined) {
    console.error('timeline 需要一个事件文件路径\n')
    console.error(usage())
    return 2
  }

  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (err) {
    console.error(`读不到文件 ${file}：${(err as Error).message}`)
    return 1
  }

  const timeline = buildTimeline(parseEventLines(content.split('\n')))
  console.log(formatTimeline(timeline))

  if (timeline.events.length === 0) {
    console.error('\n没有任何有效事件。')
    return 1
  }
  return 0
}

process.exitCode = main(process.argv.slice(2))
