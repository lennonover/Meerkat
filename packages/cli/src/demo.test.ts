import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseContract } from '@meerkat-labs/contracts'
import { parseGoldList } from '@meerkat-labs/core'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = resolve(HERE, '../dist/index.js')
const DEMO = resolve(HERE, '../demo')

function runDemo(args: string[]) {
  return spawnSync(process.execPath, [CLI, 'demo', ...args], { encoding: 'utf8' })
}

describe('内置 demo 数据自包含', () => {
  it('契约、gold 集与两组运行清单引用的文件全部存在', () => {
    for (const name of ['contract.yml', 'failure-contract.yml', 'compare-contract.yml', 'gold.jsonl', 'runs-a.jsonl', 'runs-b.jsonl']) {
      expect(existsSync(join(DEMO, name)), name).toBe(true)
    }
    for (const name of ['contract.yml', 'failure-contract.yml', 'compare-contract.yml']) {
      expect(parseContract(readFileSync(join(DEMO, name), 'utf8')).issues).toEqual([])
    }
    const gold = parseGoldList(readFileSync(join(DEMO, 'gold.jsonl'), 'utf8'))
    expect(gold.cases).toHaveLength(4)
    for (const c of gold.cases) {
      expect(existsSync(join(DEMO, c.path)), c.path).toBe(true)
    }
    for (const name of ['runs-a.jsonl', 'runs-b.jsonl']) {
      const lines = readFileSync(join(DEMO, name), 'utf8').trim().split('\n')
      expect(lines).toHaveLength(12)
      for (const line of lines) {
        const rec = JSON.parse(line) as { path: string }
        expect(existsSync(join(DEMO, rec.path)), rec.path).toBe(true)
      }
    }
  })
})

describe('meerkat demo — 零配置全链路', () => {
  it('跑通 timeline / verify / audit / signals / compare / report 并产出确定性 HTML', () => {
    expect(existsSync(CLI), `缺少构建产物 ${CLI}，请先 pnpm build`).toBe(true)
    const out1 = mkdtempSync(join(tmpdir(), 'meerkat-demo-test-'))
    const out2 = mkdtempSync(join(tmpdir(), 'meerkat-demo-test-'))
    try {
      const r1 = runDemo(['--out', out1])
      expect(r1.status, r1.stderr || r1.stdout.slice(-600)).toBe(0)
      for (const step of ['timeline', 'verify', 'audit', 'signals', 'compare', 'report']) {
        expect(r1.stdout).toContain(`meerkat ${step}`)
      }
      expect(r1.stdout).toContain('McNemar 精确检验 p=0.00098 → 显著')
      expect(r1.stdout).toContain('判分器 4/4 一致')
      expect(existsSync(join(out1, 'audit.json'))).toBe(true)
      expect(existsSync(join(out1, 'compare.json'))).toBe(true)
      expect(readFileSync(join(out1, 'report.html'), 'utf8')).toContain('<!doctype html>')

      const r2 = runDemo(['--out', out2])
      expect(r2.status, r2.stderr).toBe(0)
      expect(readFileSync(join(out1, 'report.html'), 'utf8')).toBe(readFileSync(join(out2, 'report.html'), 'utf8'))
    } finally {
      rmSync(out1, { recursive: true, force: true })
      rmSync(out2, { recursive: true, force: true })
    }
  }, 30_000)

  it('拒绝 --out 指向内置 demo 目录与未知参数', () => {
    expect(runDemo(['--out', DEMO]).status).toBe(2)
    const bad = runDemo(['--nope'])
    expect(bad.status).toBe(2)
    expect(bad.stderr).toContain('不认识参数')
    expect(runDemo(['--help']).status).toBe(0)
  }, 30_000)
})
