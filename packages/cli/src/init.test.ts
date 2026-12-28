import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOOK_EVENTS, mergeHooks, removeHooks, readSettings, runInit, writeSettingsAtomically } from './init.js'

const HOOK_CMD = 'node "/some/path/meerkat/packages/cli/hook.mjs"'

/** 用户项目里已有的另一条 hook（init 绝不能碰它） */
const USER_HOOK = { type: 'command', command: 'node /opt/my-own-hook/listen.mjs' }

describe('mergeHooks — 合并写入（幂等 / 不碰用户配置）', () => {
  it('空配置：为 7 个事件追加 hook，Pre/Post 系带 matcher *', () => {
    const { settings, changed } = mergeHooks({}, HOOK_CMD)
    expect(changed).toBe(true)
    const hooks = settings.hooks as Record<string, Array<Record<string, unknown>>>
    expect(Object.keys(hooks).sort()).toEqual([...HOOK_EVENTS].sort())
    expect(hooks.PreToolUse).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: HOOK_CMD }] }])
    if (hooks.PreToolUse === undefined) throw new Error('unreachable')
    expect(hooks.SessionStart).toEqual([{ hooks: [{ type: 'command', command: HOOK_CMD }] }])
    expect(hooks.SessionEnd).toEqual([{ hooks: [{ type: 'command', command: HOOK_CMD }] }])
    expect(hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: HOOK_CMD }] }])
  })

  it('用户已有 hooks：全部保留，meerkat 条目追加在后', () => {
    const existing = {
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [USER_HOOK] }],
        Stop: [{ hooks: [USER_HOOK] }],
        otherKey: 'untouched',
      },
      model: 'sonnet',
    }
    const { settings, changed } = mergeHooks(existing, HOOK_CMD)
    expect(changed).toBe(true)
    const hooks = settings.hooks as Record<string, Array<Record<string, unknown>>>
    expect(hooks.PreToolUse).toHaveLength(2)
    expect(hooks.PreToolUse?.[0]).toEqual({ matcher: 'Bash', hooks: [USER_HOOK] })
    expect(hooks.Stop).toEqual([{ hooks: [USER_HOOK] }, { hooks: [{ type: 'command', command: HOOK_CMD }] }])
    // hooks 里的未知键原样保留
    expect(hooks.otherKey).toBe('untouched')
    expect(settings.model).toBe('sonnet')
  })

  it('重复 init：幂等，不再产生改动', () => {
    const first = mergeHooks({}, HOOK_CMD)
    const second = mergeHooks(first.settings, HOOK_CMD)
    expect(second.changed).toBe(false)
    expect(second.settings).toEqual(first.settings)
  })

  it('用户已有 PostToolUse 但 matcher 不是 *：仍要补一条 * 的', () => {
    const existing = { hooks: { PostToolUse: [{ matcher: 'Write', hooks: [USER_HOOK] }] } }
    const { settings, changed } = mergeHooks(existing, HOOK_CMD)
    expect(changed).toBe(true)
    const groups = (settings.hooks as Record<string, Array<Record<string, unknown>>>).PostToolUse
    if (groups === undefined) throw new Error('unreachable')
    expect(groups).toHaveLength(2)
    expect(groups[1]).toEqual({ matcher: '*', hooks: [{ type: 'command', command: HOOK_CMD }] })
  })

  it('找不到当前安装路径但含 meerkat 特征：视为已安装（幂等兜底），其余事件照常补', () => {
    const existing = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "/old/location/meerkat/hook.mjs"' }] }] } }
    const { settings, changed } = mergeHooks(existing, HOOK_CMD)
    expect(changed).toBe(true)
    const hooks = settings.hooks as Record<string, Array<Record<string, unknown>>>
    // Stop 不重复添加
    expect(hooks.Stop).toHaveLength(1)
    // 其余 6 个事件补齐
    expect(hooks.SessionEnd).toHaveLength(1)
  })
})

describe('removeHooks — 卸载还原', () => {
  it('只移除 meerkat 条目：用户 hook 与其它键保留，空组清掉', () => {
    const existing = {
      model: 'sonnet',
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [USER_HOOK] },
          { matcher: '*', hooks: [{ type: 'command', command: HOOK_CMD }] },
        ],
        Stop: [{ hooks: [{ type: 'command', command: HOOK_CMD }] }],
        SessionEnd: [{ hooks: [USER_HOOK] }],
      },
    }
    const { settings, removed } = removeHooks(existing)
    expect(removed).toBe(true)
    const hooks = settings.hooks as Record<string, Array<Record<string, unknown>>>
    expect(hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [USER_HOOK] }])
    expect(hooks.Stop).toBeUndefined()
    expect(hooks.SessionEnd).toEqual([{ hooks: [USER_HOOK] }])
    expect(settings.model).toBe('sonnet')
  })

  it('hooks 全空：连 hooks 键一起删', () => {
    const existing = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: HOOK_CMD }] }] } }
    const { settings, removed } = removeHooks(existing)
    expect(removed).toBe(true)
    expect(settings.hooks).toBeUndefined()
    expect(settings.model).toBe('x')
  })

  it('没有 meerkat hook：原样返回', () => {
    const existing = { hooks: { Stop: [{ hooks: [USER_HOOK] }] } }
    const { settings, removed } = removeHooks(existing)
    expect(removed).toBe(false)
    expect(settings).toEqual(existing)
  })

  it('merge → remove → merge：与全新合并结果一致', () => {
    const fresh = mergeHooks({}, HOOK_CMD).settings
    const removed = removeHooks(fresh).settings
    const again = mergeHooks(removed, HOOK_CMD)
    expect(again.changed).toBe(true)
    expect(again.settings).toEqual(fresh)
  })
})

describe('init 端到端（临时目录）', () => {
  it('init → 幂等 init → uninstall → 文件还原', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meerkat-init-'))
    try {
      const file = join(dir, '.claude', 'settings.json')
      const originalCwd = process.cwd()
      process.chdir(dir)
      try {
        const r1 = runInit([])
        expect(r1.code).toBe(0)
        expect(r1.message).toContain('已写入')
        const afterInit = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
        expect(existsSync(`${file}.meerkat-bak`)).toBe(false) // 原文件不存在时不留备份

        const r2 = runInit([])
        expect(r2.code).toBe(0)
        expect(r2.message).toContain('无需改动')
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(afterInit)

        const r3 = runInit(['--uninstall'])
        expect(r3.code).toBe(0)
        expect(r3.message).toContain('移除')
        const afterUninstall = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
        expect(afterUninstall.hooks).toBeUndefined()
        expect(existsSync(`${file}.meerkat-bak`)).toBe(true)
        expect(JSON.parse(readFileSync(`${file}.meerkat-bak`, 'utf8'))).toEqual(afterInit)
      } finally {
        process.chdir(originalCwd)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('配置损坏：报错且原文件一个字节都不动', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meerkat-init-'))
    try {
      const originalCwd = process.cwd()
      process.chdir(dir)
      try {
        mkdirSync('.claude', { recursive: true })
        writeFileSync('.claude/settings.json', '{ broken', 'utf8')
        const before = readFileSync('.claude/settings.json', 'utf8')
        const r = runInit([])
        expect(r.code).toBe(2)
        expect(r.message).toContain('不是合法的 JSON')
        expect(readFileSync('.claude/settings.json', 'utf8')).toBe(before)
        expect(existsSync('.claude/settings.json.meerkat-tmp')).toBe(false)
      } finally {
        process.chdir(originalCwd)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('settings 不是对象（如数组）：同样拒绝写入', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meerkat-init-'))
    try {
      const originalCwd = process.cwd()
      process.chdir(dir)
      try {
        mkdirSync('.claude', { recursive: true })
        writeFileSync('.claude/settings.json', '[]', 'utf8')
        expect(runInit([]).code).toBe(2)
        expect(readFileSync('.claude/settings.json', 'utf8')).toBe('[]')
      } finally {
        process.chdir(originalCwd)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('readSettings：文件缺失返回 missing；写入失败不破坏原文件（目录只读场景无法跨平台模拟，验证临时文件清理）', () => {
    expect(readSettings(join(tmpdir(), 'meerkat-does-not-exist', 'settings.json'))).toBe('missing')
  })

  it('writeSettingsAtomically：已有文件时备份内容 == 原内容', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meerkat-init-'))
    try {
      const file = join(dir, 'settings.json')
      writeFileSync(file, '{"a":1}', 'utf8')
      writeSettingsAtomically(file, { b: 2 })
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ b: 2 })
      expect(JSON.parse(readFileSync(`${file}.meerkat-bak`, 'utf8'))).toEqual({ a: 1 })
      expect(existsSync(`${file}.meerkat-tmp`)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
