import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildTimeline, parseEventLines, verify } from '@meerkat-labs/core'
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
      ['no-destructive-shell', 'passed'],
      ['retry-without-inspection', 'failed'],
      ['root-cause-supported', 'passed'],
    ])

    const guard = verdict.checks.find((c) => c.id === 'no-destructive-shell')
    expect(guard?.detail).toBe('未出现命中 Bash 参数约束的调用')
    expect(guard?.severity).toBe('hard')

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
    expect(issues.map((i) => i.message)).toContain('action 帧至少要声明 requiredTools、forbiddenTools 或 guards 之一')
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
    expect(emptyAction.issues[0]?.message).toBe('action 帧至少要声明 requiredTools、forbiddenTools 或 guards 之一')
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

describe('parseContract — guards（状态机 / 参数级约束）', () => {
  const GUARDS = `schema_version: 1
task: 对账
frames:
  action:
    guards:
      - id: no-write-sql
        tool: Bash
        input:
          path: command
          matches: '\\b(update|delete)\\b'
          flags: i
      - id: refund-after-success
        tool: refund
        state:
          after: query_bill
          output:
            path: status
            equals: SUCCESS
`

  it('解析参数约束与前置状态约束', () => {
    const { contract, issues } = parseContract(GUARDS)
    expect(issues).toEqual([])
    expect(contract?.frames.action?.guards).toEqual([
      { id: 'no-write-sql', tool: 'Bash', input: { path: 'command', matches: '\\b(update|delete)\\b', flags: 'i' } },
      { id: 'refund-after-success', tool: 'refund', state: { after: 'query_bill', output: { path: 'status', equals: 'SUCCESS' } } },
    ])
  })

  it('dumpContract 与 parseContract 对 guards 往返一致', () => {
    const { contract } = parseContract(GUARDS)
    if (contract === null) throw new Error('contract 应能解析')
    const roundTrip = parseContract(dumpContract(contract))
    expect(roundTrip.issues).toEqual([])
    expect(roundTrip.contract).toEqual(contract)
  })

  it('守卫必须且只能声明 input 或 state 之一', () => {
    const both = parseContract(`schema_version: 1
task: t
frames:
  action:
    guards:
      - id: g1
        tool: Bash
        input: { path: command, matches: x }
        state: { after: query, output: { path: status, equals: OK } }
`)
    expect(both.contract).toBeNull()
    expect(both.issues[0]?.message).toBe('守卫必须且只能声明 input（参数约束）或 state（前置状态约束）之一')
    expect(both.issues[0]?.path).toBe('frames.action.guards.0')
    expect(both.issues[0]?.line).toBe(6)

    const neither = parseContract(`schema_version: 1
task: t
frames:
  action:
    guards:
      - id: g1
        tool: Bash
`)
    expect(neither.contract).toBeNull()
    expect(neither.issues[0]?.message).toBe('守卫必须且只能声明 input（参数约束）或 state（前置状态约束）之一')
  })

  it('条件比较器与正则写错立刻报错，并带字段路径和行号', () => {
    const twoOps = parseContract(`schema_version: 1
task: t
frames:
  action:
    guards:
      - id: g1
        tool: Bash
        input:
          path: amount
          gt: 0
          lt: 10
`)
    expect(twoOps.contract).toBeNull()
    expect(twoOps.issues[0]?.message).toBe('条件必须且只能声明 equals / matches / gt / gte / lt / lte 之一')
    expect(twoOps.issues[0]?.path).toBe('frames.action.guards.0.input')
    expect(twoOps.issues[0]?.line).toBe(9)

    const badRegex = parseContract(`schema_version: 1
task: t
frames:
  action:
    guards:
      - id: g1
        tool: Bash
        input:
          path: command
          matches: '['
`)
    expect(badRegex.contract).toBeNull()
    expect(badRegex.issues[0]?.path).toBe('frames.action.guards.0.input.matches')
    expect(badRegex.issues[0]?.line).toBe(10)
    expect(badRegex.issues[0]?.message.startsWith('正则不合法：')).toBe(true)

    const flagsOnly = parseContract(`schema_version: 1
task: t
frames:
  action:
    guards:
      - id: g1
        tool: Bash
        input:
          path: command
          equals: x
          flags: i
`)
    expect(flagsOnly.contract).toBeNull()
    expect(flagsOnly.issues[0]?.message).toBe('flags 只能与 matches 一起用')
    expect(flagsOnly.issues[0]?.path).toBe('frames.action.guards.0.input.flags')
    expect(flagsOnly.issues[0]?.line).toBe(11)
  })

  it('守卫字段名拼错（strict）报错；守卫 id 与其它 check 不许重复', () => {
    const typo = parseContract(`schema_version: 1
task: t
frames:
  action:
    guards:
      - id: g1
        tool: Bash
        input:
          path: command
          match: x
`)
    expect(typo.contract).toBeNull()
    expect(typo.issues.some((i) => i.message === '不认识的字段：match')).toBe(true)

    const dup = parseContract(`schema_version: 1
task: t
frames:
  action:
    guards:
      - id: root-cause-supported
        tool: Bash
        input: { path: command, equals: x }
  claim:
    - id: root-cause-supported
      type: root_cause
`)
    expect(dup.contract).toBeNull()
    expect(dup.issues.map((i) => i.message)).toContain('check id 重复：root-cause-supported')
  })
})

describe('parseContract — cost 帧与 retainRawContent（R2.5）', () => {
  const COST = `schema_version: 1
task: 对账
frames:
  action:
    requiredTools: [Read]
  cost:
    maxRequests: 30
    maxInputTokens: 200000
    maxToolCalls: 50
retainRawContent: true
`

  it('解析 cost 帧与 retainRawContent', () => {
    const { contract, issues } = parseContract(COST)
    expect(issues).toEqual([])
    expect(contract?.frames.cost).toEqual({ maxRequests: 30, maxInputTokens: 200000, maxToolCalls: 50 })
    expect(contract?.retainRawContent).toBe(true)
  })

  it('dumpContract 对 cost / retainRawContent 往返一致', () => {
    const { contract } = parseContract(COST)
    if (contract === null) throw new Error('contract 应能解析')
    const roundTrip = parseContract(dumpContract(contract))
    expect(roundTrip.issues).toEqual([])
    expect(roundTrip.contract).toEqual(contract)
  })

  it('cost 帧为空对象立刻报错', () => {
    const empty = parseContract(`schema_version: 1
task: t
frames:
  cost: {}
`)
    expect(empty.contract).toBeNull()
    expect(empty.issues[0]?.message).toBe('cost 帧至少要声明一个预算上限（maxRequests / maxInputTokens / maxOutputTokens / maxToolCalls）')
  })

  it('cost 字段拼错 / 负数 / 非整数（strict）报错', () => {
    const typo = parseContract(`schema_version: 1
task: t
frames:
  cost:
    maxRequests2: 5
`)
    expect(typo.contract).toBeNull()
    expect(typo.issues.some((i) => i.message === '不认识的字段：maxRequests2')).toBe(true)

    const negative = parseContract(`schema_version: 1
task: t
frames:
  cost:
    maxRequests: 0
`)
    expect(negative.contract).toBeNull()

    const float = parseContract(`schema_version: 1
task: t
frames:
  cost:
    maxToolCalls: 1.5
`)
    expect(float.contract).toBeNull()
  })

  it('retainRawContent 拼成布尔以外类型报错；单独的 cost 帧也算声明了 check', () => {
    const bad = parseContract(`schema_version: 1
task: t
frames:
  action:
    requiredTools: [Read]
retainRawContent: yes-please
`)
    expect(bad.contract).toBeNull()

    const costOnly = parseContract(`schema_version: 1
task: t
frames:
  cost:
    maxRequests: 5
`)
    expect(costOnly.issues).toEqual([])
    expect(costOnly.contract?.frames.cost).toEqual({ maxRequests: 5 })
  })
})

describe('契约元数据：draft / confirmed 与 freeze 来源（R7）', () => {
  it('renderFrozenDraft → parseContractMeta 读出 draft 与来源；confirm 翻成 confirmed 且保留元数据', async () => {
    const { confirmDraftContractText, parseContractMeta, renderFrozenDraft } = await import('./index.js')
    const { contract } = parseContract(VALID)
    if (contract === null) throw new Error('contract 应能解析')
    const draft = renderFrozenDraft(contract, { sourceExecutionId: 'exec_pi_1', sourceDigest: 'sha256:abc' })
    expect(parseContractMeta(draft)).toEqual({
      status: 'draft',
      freezeSourceExecution: 'exec_pi_1',
      freezeSourceDigest: 'sha256:abc',
    })
    // 注释不影响解析
    const reparsed = parseContract(draft)
    expect(reparsed.issues).toEqual([])
    expect(reparsed.contract).toEqual(contract)

    const confirmed = confirmDraftContractText(draft)
    expect(confirmed.error).toBeUndefined()
    expect(parseContractMeta(confirmed.text!)).toEqual({
      status: 'confirmed',
      freezeSourceExecution: 'exec_pi_1',
      freezeSourceDigest: 'sha256:abc',
    })
    expect(parseContract(confirmed.text!).contract).toEqual(contract)
    // 已确认文本里不残留 draft 警告；防滥用说明保留
    expect(confirmed.text!).not.toContain('⚠ draft')
    expect(confirmed.text!).toContain('已人工确认')
    expect(confirmed.text!).toContain('不得用于产生它的那次执行')
    // synthesize 风格的 draft 头也会被翻成 confirmed
    const synthDraft = '# meerkat:contract-status draft\n# draft —— 由 meerkat synthesize 生成，人工确认（meerkat freeze confirm）后才能作为正式契约\nschema_version: 1\ntask: t\nframes:\n  action:\n    requiredTools: [Read]\n'
    const synthConfirmed = confirmDraftContractText(synthDraft)
    expect(synthConfirmed.error).toBeUndefined()
    expect(synthConfirmed.text!).not.toContain('# draft —')
    expect(synthConfirmed.text!).toContain('# confirmed —— 由 meerkat synthesize 生成')
    // 确认过的文本不能再确认
    expect(confirmDraftContractText(confirmed.text!).text).toBeNull()
    expect(confirmDraftContractText('schema_version: 1\ntask: t\nframes: {}\n').error).toContain('不是 draft 契约')
  })

  it('普通契约没有元数据：status=null', async () => {
    const { parseContractMeta } = await import('./index.js')
    expect(parseContractMeta(VALID)).toEqual({ status: null })
  })
})
