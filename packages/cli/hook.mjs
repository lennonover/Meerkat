#!/usr/bin/env node
// meerkat 采集 hook：把 Claude Code 的 hook payload 原样追加一行到 JSONL，永远 exit 0。
//
// 输出位置：
// - $MEERKAT_RAW 显式指定文件时用它
// - 否则 ~/.meerkat/captures/raw-<session_id>.jsonl（按 session 分文件，import 按 session_id 过滤）
//
// 由 `meerkat init` 写进 .claude/settings.json 的 hooks 配置。只做"原样追加"：
// 时间戳补 captured_at（hook 可能并行写入，顺序靠它 + 到达序），转换在 import 阶段做。
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => {
  buf += c
})
process.stdin.on('end', () => {
  let payload
  try {
    payload = JSON.parse(buf)
  } catch {
    payload = { _raw: buf }
  }
  try {
    const sid =
      payload !== null && typeof payload === 'object' && typeof payload.session_id === 'string'
        ? payload.session_id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'unknown'
        : 'unknown'
    const dir = process.env.MEERKAT_DIR ?? join(homedir(), '.meerkat', 'captures')
    mkdirSync(dir, { recursive: true })
    const file = process.env.MEERKAT_RAW ?? join(dir, `raw-${sid}.jsonl`)
    appendFileSync(
      file,
      JSON.stringify({ captured_at: Date.now(), hook: payload?.hook_event_name, payload }) + '\n',
    )
  } catch {
    // 采集失败不能影响 Agent 本身：吞掉错误，永远 exit 0
  }
  process.exit(0)
})
process.stdin.resume()
