import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/**
 * `meerkat init` / `meerkat init --uninstall`：
 * 把采集 hook 写进 Claude Code 的 settings.json（或从其中移除）。
 *
 * 纪律（PLAN §10 A）：
 * - 只合并自己那条 hook，用户已有的 hooks 一律保留
 * - 幂等：重复 init 不产生重复条目、不重写文件
 * - 写入前备份原文件；临时文件 + rename，写失败不动原文件
 * - 配置损坏（非法 JSON）→ 报错退出，绝不覆盖
 */

/** 需要采集的 hook 事件；Pre/Post 系要 matcher "*" */
export const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'SessionEnd',
] as const

const MATCHER_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure'])

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** hook 命令的识别特征：精确匹配当前路径；或含 meerkat 字样（兜底覆盖历史安装位置变动） */
function isMeerkatCommand(command: unknown, hookCommand: string): boolean {
  if (typeof command !== 'string') return false
  if (hookCommand !== '' && command === hookCommand) return true
  const lower = command.toLowerCase()
  return lower.includes('meerkat') && lower.includes('hook')
}

export interface HookMergeResult {
  settings: Record<string, unknown>
  /** true = 有改动需要写盘；false = 已是期望状态（幂等，不动文件） */
  changed: boolean
}

/** 把 meerkat 的 hook 追加进 settings 的 hooks；不碰其它键与用户已有 hook */
export function mergeHooks(settings: Record<string, unknown>, hookCommand: string): HookMergeResult {
  const rawHooks = isObject(settings.hooks) ? structuredClone(settings.hooks) : {}
  const hooks: Record<string, unknown> = rawHooks
  let changed = false

  for (const event of HOOK_EVENTS) {
    const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : []
    const already = groups.some((g) => {
      if (!isObject(g)) return false
      if (MATCHER_EVENTS.has(event) && g.matcher !== '*') return false
      const inner = Array.isArray(g.hooks) ? g.hooks : []
      return inner.some((h) => isObject(h) && isMeerkatCommand(h.command, hookCommand))
    })
    if (already) continue
    changed = true
    const entry = { type: 'command', command: hookCommand }
    const group = MATCHER_EVENTS.has(event) ? { matcher: '*', hooks: [entry] } : { hooks: [entry] }
    hooks[event] = [...groups, group]
  }

  return { settings: { ...settings, hooks }, changed }
}

/** 从 settings 的 hooks 里移除 meerkat 的 hook；返回是否移除了任何条目 */
export function removeHooks(settings: Record<string, unknown>): { settings: Record<string, unknown>; removed: boolean } {
  if (!isObject(settings.hooks)) return { settings, removed: false }
  const hooks: Record<string, unknown> = {}
  let removed = false

  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups
      continue
    }
    const keptGroups: unknown[] = []
    for (const g of groups) {
      if (!isObject(g) || !Array.isArray(g.hooks)) {
        keptGroups.push(g)
        continue
      }
      const keptHooks = g.hooks.filter((h) => {
        const mine = isObject(h) && isMeerkatCommand(h.command, '')
        if (mine) removed = true
        return !mine
      })
      if (keptHooks.length === 0) continue
      keptGroups.push({ ...g, hooks: keptHooks })
    }
    if (keptGroups.length > 0) hooks[event] = keptGroups
  }

  if (!removed) return { settings, removed: false }
  const next = { ...settings }
  if (Object.keys(hooks).length === 0) delete next.hooks
  else next.hooks = hooks
  return { settings: next, removed }
}

/** hook 脚本的安装路径：CLI 包根目录下的 hook.mjs（npx / 源码运行都成立） */
export function hookScriptPath(): string {
  return fileURLToPath(new URL('../hook.mjs', import.meta.url))
}

export function settingsPath(user: boolean): string {
  return user ? join(homedir(), '.claude', 'settings.json') : join(process.cwd(), '.claude', 'settings.json')
}

export interface InitIoResult {
  code: number
  message: string
}

/** 读 settings；不存在 → 空对象；损坏 → null（调用方报错退出，不动文件） */
export function readSettings(file: string): Record<string, unknown> | null | 'missing' {
  if (!existsSync(file)) return 'missing'
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isObject(value)) return null
    return value
  } catch {
    return null
  }
}

/** 原子写：临时文件 + rename；写前备份原文件；目录不存在则建 */
export function writeSettingsAtomically(file: string, settings: Record<string, unknown>): void {
  mkdirSync(dirname(file), { recursive: true })
  if (existsSync(file)) {
    copyFileSync(file, `${file}.meerkat-bak`)
  }
  const tmp = `${file}.meerkat-tmp`
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

export function runInit(argv: string[]): InitIoResult {
  let uninstall = false
  let user = false
  for (const arg of argv) {
    if (arg === '--uninstall') uninstall = true
    else if (arg === '--user') user = true
    else {
      return { code: 2, message: `init 不认识的参数：${arg}\n用法：meerkat init [--user] [--uninstall]` }
    }
  }

  const file = settingsPath(user)
  const parsed = readSettings(file)
  if (parsed === null) {
    return { code: 2, message: `${file} 不是合法的 JSON 对象，已保留原文件。请手工修复后再运行 init` }
  }

  if (uninstall) {
    if (parsed === 'missing') return { code: 0, message: `${file} 不存在，没有需要移除的 hook` }
    const { settings, removed } = removeHooks(parsed)
    if (!removed) return { code: 0, message: `${file} 里没有 meerkat 的 hook，未做改动` }
    try {
      writeSettingsAtomically(file, settings)
    } catch (err) {
      return { code: 1, message: `写入失败，原文件未改动：${(err as Error).message}` }
    }
    return { code: 0, message: `已从 ${file} 移除 meerkat hook（原文件备份在 ${file}.meerkat-bak）` }
  }

  const hookCommand = `node "${hookScriptPath()}"`
  if (parsed === 'missing') {
    const { settings } = mergeHooks({}, hookCommand)
    try {
      writeSettingsAtomically(file, settings)
    } catch (err) {
      return { code: 1, message: `写入失败：${(err as Error).message}` }
    }
    return { code: 0, message: `已写入 ${file}\n录像默认写到 ~/.meerkat/captures/raw-<session_id>.jsonl（可用 $MEERKAT_RAW 覆盖）\n跑完 Agent 后：meerkat import <raw-*.jsonl> --format claude-code -o events.jsonl` }
  }

  const { settings, changed } = mergeHooks(parsed, hookCommand)
  if (!changed) {
    return { code: 0, message: `${file} 已配置 meerkat hook，无需改动` }
  }
  try {
    writeSettingsAtomically(file, settings)
  } catch (err) {
    return { code: 1, message: `写入失败，原文件未改动：${(err as Error).message}` }
  }
  return {
    code: 0,
    message: `已合并写入 ${file}（原文件备份在 ${file}.meerkat-bak）\n录像默认写到 ~/.meerkat/captures/raw-<session_id>.jsonl（可用 $MEERKAT_RAW 覆盖）\n跑完 Agent 后：meerkat import <raw-*.jsonl> --format claude-code -o events.jsonl`,
  }
}
