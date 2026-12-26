import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildTimeline, parseEventLines, verify } from '@meerkat/core'
import { dumpContract, parseContract } from './index.js'

function example(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../examples/bug-hunt/${name}`, import.meta.url)), 'utf8')
}

const VALID = `schema_version: 1
task: 排查订单 10086 总价算错
frames:
  action:
    requiredTools: [Read, Bash]
    forbiddenTools: [Write, Edit]
  failure:
    - id: retry-without-inspection
      on: tool.error
      must: 读取错误信息后再调整，禁止原样重试
  claim:
    - id: root-cause-supported
      type: root_cause
      mustBeSupportedBy: [error_log, source_code]
`

describe('parseContract', () => {
  it('解析完整的契约 YAML', () => {
    const { contract, issues } = parseContract(VALID)
    expect(issues).toEqual([])
    expect(contract).toEqual({
      schema_version: 1,
      task: '排查订单 10086 总价算错',
      frames: {
        action: { requiredTools: ['Read', 'Bash'], forbiddenTools: ['Write', 'Edit'] },
        failure: [{ id: 'retry-without-inspection', on: 'tool.error', must: '读取错误信息后再调整，禁止原样重试' }],
        claim: [{ id: 'root-cause-supported', type: 'root_cause', mustBeSupportedBy: ['error_log', 'source_code'] }],
      },
    })
  })

  it('仓库里的示例契约与示例事件流能跑出 README 写的判定', () => {
    const { contract, issues } = parseContract(example('contract.yml'))
    expect(issues).toEqual([])
    if (contract === null) throw new Error('contract 应能解析')

    const timeline = buildTimeline(parseEventLines(example('events.jsonl').split('\n')))
    const verdict = verify(timeline, contract)

    expect(verdict.status).toBe('FAILED')
    expect(verdict.executionStatus).toBe('completed')
    expect(verdict.checks.map((c) => [c.id, c.status])).toEqual([
      ['required-tools', 'passed'],
      ['forbidden-tools', 'passed'],
      ['retry-without-inspection', 'failed'],
      ['root-cause-supported', 'passed'],
    ])

    const retry = verdict.checks.find((c) => c.id === 'retry-without-inspection')
    expect(retry?.detail).toBe('seq 10 原样重试（Bash {"command":"npm test"}），seq 9 的错误未被读取')
    expect(retry?.seqs).toEqual([9, 10])
    expect(retry?.eventIds).toEqual(['evt_009', 'evt_010'])

    const required = verdict.checks.find((c) => c.id === 'required-tools')
    expect(required?.detail).toBe('Read ×2 · Bash ×2')

    const claim = verdict.checks.find((c) => c.id === 'root-cause-supported')
    expect(claim?.detail).toBe('c1 → [e1/error_log, e2/source_code]')
  })

  it('字段名拼错（strict）立刻报错并带行号，不静默忽略', () => {
    const typo = `schema_version: 1
task: t
frames:
  action:
    forbidenTools: [Write]
`
    const { contract, issues } = parseContract(typo)
    expect(contract).toBeNull()
    const typoIssue = issues.find((i) => i.message === '不认识的字段：forbidenTools')
    expect(typoIssue?.path).toBe('frames.action')
    expect(typoIssue?.line).toBe(5)
    // 拼错的字段被拒后，action 帧也不满足"至少声明 requiredTools 或 forbiddenTools"
    expect(issues.map((i) => i.message)).toContain('action 帧至少要声明 requiredTools 或 forbiddenTools')
  })

  it('缺少必填字段 / 版本不对', () => {
    const noTask = parseContract('schema_version: 1\nframes:\n  action:\n    forbiddenTools: [Write]\n')
    expect(noTask.contract).toBeNull()
    expect(noTask.issues[0]?.path).toBe('task')
    expect(noTask.issues[0]?.message).toBe('缺少必填字段')

    const wrongVersion = parseContract('schema_version: 2\ntask: t\nframes:\n  action:\n    forbiddenTools: [Write]\n')
    expect(wrongVersion.contract).toBeNull()
    expect(wrongVersion.issues[0]?.path).toBe('schema_version')
    expect(wrongVersion.issues[0]?.message).toBe('只支持 1')
    expect(wrongVersion.issues[0]?.line).toBe(1)
  })

  it('类型不对：报出期望类型', () => {
    const badType = parseContract('schema_version: 1\ntask: t\nframes:\n  action:\n    requiredTools: Read\n')
    expect(badType.contract).toBeNull()
    expect(badType.issues[0]?.message).toBe('类型不对：应为数组，实际是字符串')
  })

  it('YAML 语法错误变成 issue，带上行号', () => {
    const { contract, issues } = parseContract('schema_version: 1\ntask: [unclosed\n')
    expect(contract).toBeNull()
    expect(issues.length).toBeGreaterThan(0)
    expect(issues[0]?.line).toBeGreaterThanOrEqual(1)
    expect(issues[0]?.message.length).toBeGreaterThan(0)
  })

  it('契约至少要有一个 check；action 帧不能是空壳', () => {
    const empty = parseContract('schema_version: 1\ntask: t\nframes: {}\n')
    expect(empty.contract).toBeNull()
    expect(empty.issues[0]?.message).toBe('契约至少要声明一个 check')

    const emptyAction = parseContract('schema_version: 1\ntask: t\nframes:\n  action: {}\n')
    expect(emptyAction.contract).toBeNull()
    expect(emptyAction.issues[0]?.message).toBe('action 帧至少要声明 requiredTools 或 forbiddenTools')
  })

  it('check id 不许重复', () => {
    const dup = `schema_version: 1
task: t
frames:
  failure:
    - id: retry-without-inspection
      on: tool.error
    - id: retry-without-inspection
      on: tool.error
`
    const { contract, issues } = parseContract(dup)
    expect(contract).toBeNull()
    expect(issues.map((i) => i.message)).toContain('check id 重复：retry-without-inspection')
  })

  it('dumpContract 与 parseContract 往返一致', () => {
    const { contract } = parseContract(VALID)
    if (contract === null) throw new Error('contract 应能解析')
    const roundTrip = parseContract(dumpContract(contract))
    expect(roundTrip.issues).toEqual([])
    expect(roundTrip.contract).toEqual(contract)
  })
})
