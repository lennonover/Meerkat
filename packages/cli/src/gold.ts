import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseGoldList, type GoldCase } from '@meerkat-labs/core'

/**
 * gold 资产文件操作（R5）：评测资产的沉淀入口。
 *
 * gold.jsonl 是唯一资产文件；mine / 反馈入口只往里写 draft，
 * 人工 `gold confirm` 后用例才生效。文件保留注释行；写入用临时文件 + rename。
 */

export interface GoldOpResult {
  code: number
  message: string
}

/** 追加一条用例；id 重复时拒绝（不动原文件） */
export function addGoldCase(file: string, goldCaseValue: GoldCase): GoldOpResult {
  let lines: string[] = []
  if (existsSyncSafe(file)) {
    const text = readFileSync(file, 'utf8')
    const { cases, issues } = parseGoldList(text)
    if (issues.length > 0) {
      return { code: 2, message: `gold 清单有 ${issues.length} 处不合法，拒绝写入（先修复）：\n  ${issues.join('\n  ')}` }
    }
    if (cases.some((c) => c.id === goldCaseValue.id)) {
      return { code: 2, message: `用例 id "${goldCaseValue.id}" 已存在，换个 id（不动原文件）` }
    }
    lines = text.split('\n')
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  }

  lines.push(JSON.stringify(goldCaseValue))
  const error = writeGoldFileAtomically(file, lines)
  if (error !== null) return { code: 1, message: error }
  return { code: 0, message: `已写入 ${goldCaseValue.status === 'draft' ? '草稿' : '用例'} ${goldCaseValue.id} → ${file}` }
}

/** 把 draft 翻成 confirmed；只改那一行，其余内容（含注释）原样保留 */
export function confirmGoldCase(file: string, id: string): GoldOpResult {
  if (!existsSyncSafe(file)) return { code: 1, message: `读不到 ${file}` }
  const text = readFileSync(file, 'utf8')
  const lines = text.split('\n')
  let found = false
  const updated = lines.map((line) => {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) return line
    let value: unknown
    try {
      value = JSON.parse(trimmed)
    } catch {
      return line
    }
    if (value === null || typeof value !== 'object') return line
    const obj = value as Record<string, unknown>
    if (obj.id !== id) return line
    found = true
    return JSON.stringify({ ...obj, status: 'confirmed' })
  })
  if (!found) return { code: 1, message: `没有找到用例 "${id}"` }
  const error = writeGoldFileAtomically(file, updated)
  if (error !== null) return { code: 1, message: error }
  return { code: 0, message: `用例 ${id} 已确认为正式 gold 用例` }
}

/** 列出全部用例（含 draft 状态标记） */
export function listGoldCases(file: string): GoldOpResult & { cases: GoldCase[] } {
  if (!existsSyncSafe(file)) return { code: 1, message: `读不到 ${file}`, cases: [] }
  const { cases, issues } = parseGoldList(readFileSync(file, 'utf8'))
  if (issues.length > 0) {
    return {
      code: 2,
      message: `gold 清单有 ${issues.length} 处不合法：\n  ${issues.join('\n  ')}`,
      cases: [],
    }
  }
  const body = cases
    .map((c) => {
      const status = c.status ?? 'confirmed'
      const source = c.source ?? 'hand'
      const extra = [
        c.expectFailBy === undefined ? '' : ` expectFailBy=${c.expectFailBy}`,
        c.feedback === undefined ? '' : ` feedback="${c.feedback}"`,
      ]
        .join('')
        .trimEnd()
      return `  ${status === 'draft' ? '◌ draft    ' : '✓ confirmed'} [${source.padEnd(8, ' ')}] ${c.id.padEnd(24, ' ')} ${c.expect}${extra === '' ? '' : `  ${extra}`}`
    })
    .join('\n')
  return { code: 0, message: `${file}（${cases.length} 条）：\n${body}`, cases }
}

function existsSyncSafe(file: string): boolean {
  try {
    readFileSync(file)
    return true
  } catch {
    return false
  }
}

/** 临时文件 + rename 原子写；失败时不留半截文件 */
function writeGoldFileAtomically(file: string, lines: string[]): string | null {
  try {
    mkdirSync(dirname(resolve(file)), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, lines.join('\n').endsWith('\n') ? lines.join('\n') : `${lines.join('\n')}\n`, 'utf8')
    renameSync(tmp, file)
    return null
  } catch (err) {
    return `写入失败：${(err as Error).message}`
  }
}
