import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addGoldCase, confirmGoldCase, listGoldCases } from './gold.js'
import type { GoldCase } from '@meerkat-labs/core'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'meerkat-gold-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
})

function draftCase(id: string, overrides: Partial<GoldCase> = {}): GoldCase {
  return { id, path: 'events.jsonl', expect: 'FAILED', status: 'draft', source: 'mine', ...overrides }
}

describe('addGoldCase', () => {
  it('新文件：写入草稿并保留一行', () => {
    const dir = tempDir()
    const file = join(dir, 'gold.jsonl')
    const r = addGoldCase(file, draftCase('c1'))
    expect(r.code).toBe(0)
    const text = readFileSync(file, 'utf8')
    expect(text.trimEnd().split('\n')).toHaveLength(1)
    expect(JSON.parse(text)).toMatchObject({ id: 'c1', status: 'draft', source: 'mine' })
  })

  it('重复 id 拒绝且不动原文件', () => {
    const dir = tempDir()
    const file = join(dir, 'gold.jsonl')
    addGoldCase(file, draftCase('c1'))
    const before = readFileSync(file, 'utf8')
    const r = addGoldCase(file, draftCase('c1', { expect: 'VERIFIED' }))
    expect(r.code).toBe(2)
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('追加时保留注释行', () => {
    const dir = tempDir()
    const file = join(dir, 'gold.jsonl')
    writeFileSync(file, '# 手写用例\n{"id":"hand-1","path":"a.jsonl","expect":"VERIFIED"}\n')
    const r = addGoldCase(file, draftCase('c1'))
    expect(r.code).toBe(0)
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n')
    expect(lines[0]).toBe('# 手写用例')
    expect(lines).toHaveLength(3)
  })

  it('损坏清单拒绝写入', () => {
    const dir = tempDir()
    const file = join(dir, 'gold.jsonl')
    writeFileSync(file, 'not json\n')
    const r = addGoldCase(file, draftCase('c1'))
    expect(r.code).toBe(2)
    expect(readFileSync(file, 'utf8')).toBe('not json\n')
  })
})

describe('confirmGoldCase', () => {
  it('draft → confirmed，只改那一行', () => {
    const dir = tempDir()
    const file = join(dir, 'gold.jsonl')
    writeFileSync(file, '# 注释\n{"id":"c1","path":"a.jsonl","expect":"FAILED","status":"draft","source":"mine"}\n{"id":"c2","path":"b.jsonl","expect":"VERIFIED"}\n')
    const r = confirmGoldCase(file, 'c1')
    expect(r.code).toBe(0)
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n')
    expect(lines[0]).toBe('# 注释')
    expect(JSON.parse(lines[1] ?? '{}')).toMatchObject({ id: 'c1', status: 'confirmed' })
    const c2 = JSON.parse(lines[2] ?? '{}') as Record<string, unknown>
    expect(c2.id).toBe('c2')
    expect('status' in c2).toBe(false)
  })

  it('不存在的 id 报错', () => {
    const dir = tempDir()
    const file = join(dir, 'gold.jsonl')
    addGoldCase(file, draftCase('c1'))
    const r = confirmGoldCase(file, 'nope')
    expect(r.code).toBe(1)
  })

  it('文件不存在报错', () => {
    const r = confirmGoldCase(join(tempDir(), 'nope.jsonl'), 'c1')
    expect(r.code).toBe(1)
  })
})

describe('listGoldCases', () => {
  it('列出草稿与正式用例', () => {
    const dir = tempDir()
    const file = join(dir, 'gold.jsonl')
    addGoldCase(file, draftCase('mine-1'))
    addGoldCase(file, draftCase('hand-1', { status: 'confirmed', source: 'hand' }))
    const r = listGoldCases(file)
    expect(r.code).toBe(0)
    expect(r.cases).toHaveLength(2)
    expect(r.message).toContain('draft')
    expect(r.message).toContain('confirmed')
  })
})
