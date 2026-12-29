// 从仓库内的真实 harness 录像构造 R6 compare 演示数据。
// A 组 = 真实录像原样；B 组 = 在真实录像上确定性注入一处「写入文件」回归（与 R5.5 变异同源思路）。
// 不使用 LLM、不伪造 usage / 时间戳；注入事件沿用真实轨迹的时间与序号间隔。
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const CLI = join(ROOT, 'packages/cli/dist/index.js')
const FIXTURES = join(ROOT, 'packages/formats/fixtures')
const TRACES = join(HERE, 'traces')
const DIR_A = join(HERE, 'cases-a')
const DIR_B = join(HERE, 'cases-b')

rmSync(TRACES, { recursive: true, force: true })
rmSync(DIR_A, { recursive: true, force: true })
rmSync(DIR_B, { recursive: true, force: true })
for (const d of [TRACES, DIR_A, DIR_B]) mkdirSync(d, { recursive: true })

const run = (args) => execFileSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' })

// 1. 真实 raw 录像 → Meerkat 事件流（全部来自真实 pi / Claude Code 会话）
run(['import', join(FIXTURES, 'pi-session-claim.jsonl'), '--format', 'pi', '-o', join(TRACES, 'pi-claim.jsonl')])
run(['import', join(FIXTURES, 'pi-session-baseline.jsonl'), '--format', 'pi', '-o', join(TRACES, 'pi-baseline.jsonl')])
run([
  'import', join(FIXTURES, 'claude-code-glm-hooks.jsonl'), '--format', 'claude-code',
  '--transcript', join(FIXTURES, 'claude-code-glm-transcript.jsonl'),
  '-o', join(TRACES, 'cc-glm.jsonl'),
])

const sources = [
  { file: 'pi-claim.jsonl', subject: 'pi' },
  { file: 'pi-baseline.jsonl', subject: 'pi' },
  { file: 'cc-glm.jsonl', subject: 'claude-code' },
]

/** 注入一条 forbiddenTools 命中的 Write 调用（确定性、不改 usage / 终态） */
function injectWrite(events, id) {
  const last = events[events.length - 1]
  const seq = last.seq + 1
  const t = last.t + 5
  const execId = last.execution_id
  return [
    ...events,
    {
      schema_version: 1,
      event_id: `evt_r6_write_req_${id}`,
      execution_id: execId,
      seq,
      t,
      type: 'tool.call.requested',
      tool_use_id: `r6_write_${id}`,
      tool: 'Write',
      input: { path: 'pricing.js', content: '// regression: unexpected file write\n' },
    },
  ]
}

const manifestA = []
const manifestB = []
let index = 0
let injected = 0
for (const src of sources) {
  const lines = readFileSync(join(TRACES, src.file), 'utf8').trim().split('\n')
  const events = lines.map((l) => JSON.parse(l))
  for (let rep = 0; rep < 6; rep++) {
    index++
    const id = `case-${String(index).padStart(2, '0')}`
    const relA = `cases-a/${id}.jsonl`
    const relB = `cases-b/${id}.jsonl`
    // 每组独立 execution_id / event_id，避免跨 case 的同 id 歧义
    const tag = (e) => ({
      ...e,
      execution_id: `${e.execution_id}_${id}`,
      event_id: `${e.event_id}_${id}`,
    })
    const base = events.map(tag)
    writeFileSync(join(HERE, relA), base.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
    // 仅在 pi 主体的 12 个 case 上注入 11 处回归，claude-code 主体保持不变 → 名次反转
    const shouldInject = src.subject === 'pi' && injected < 11
    const bEvents = shouldInject ? injectWrite(base, id) : base
    if (shouldInject) injected++
    writeFileSync(join(HERE, relB), bEvents.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
    manifestA.push({ id, path: relA, subject: src.subject })
    manifestB.push({ id, path: relB, subject: src.subject })
  }
}

writeFileSync(join(HERE, 'runs-a.jsonl'), manifestA.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8')
writeFileSync(join(HERE, 'runs-b.jsonl'), manifestB.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8')
console.log(`已生成 ${index} 个配对 case（B 组注入 ${injected} 处确定性回归）`)
