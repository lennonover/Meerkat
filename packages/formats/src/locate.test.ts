import { describe, expect, it } from 'vitest'
import { parseClaimArgs } from './claim.js'
import { pathMatches, resolveEvidence, type TrailRecord } from './locate.js'

const trail: TrailRecord[] = [
  { seq: 3, tool: 'Read', input: { path: 'pricing.js' }, text: 'function f() {}', failed: false, toolUseId: 'call_read' },
  {
    seq: 5,
    tool: 'Bash',
    input: { command: 'node test.js' },
    text: 'FAIL: 期望 4549 分，实际 4548 分',
    failed: true,
    toolUseId: 'call_fail',
  },
  {
    seq: 9,
    tool: 'Bash',
    input: { command: 'node test.js' },
    text: 'PASS',
    failed: false,
    toolUseId: 'call_pass',
  },
]

describe('pathMatches', () => {
  it('完全相同 / 按 cwd 解析 / 后缀段匹配都算命中', () => {
    expect(pathMatches('pricing.js', 'pricing.js')).toBe(true)
    expect(pathMatches('/tmp/w/pricing.js', 'pricing.js', '/tmp/w')).toBe(true)
    expect(pathMatches('/tmp/w/src/a.js', 'src/a.js')).toBe(true)
    expect(pathMatches('src/a.js', './src/a.js')).toBe(true)
  })

  it('不相干的路径不命中（避免拿同名后缀乱配）', () => {
    expect(pathMatches('/tmp/w/other.js', 'pricing.js')).toBe(false)
    expect(pathMatches('/tmp/w/xsrc/a.js', 'src/a.js')).toBe(false)
  })
})

describe('resolveEvidence', () => {
  it('file 命中最近一次 Read：source_code + source_event_seq + locator', () => {
    const [draft] = resolveEvidence([{ kind: 'file', ref: 'pricing.js' }], trail, '/tmp/w')
    expect(draft).toMatchObject({
      id: 'ev_call_read',
      type: 'source_code',
      locator: 'file:pricing.js',
      source_event_seq: 3,
    })
    expect(draft?.unresolved).toBeUndefined()
  })

  it('command 取最近一次匹配的 Bash；成功→command_output，只有失败的→error_log', () => {
    const [pass] = resolveEvidence([{ kind: 'command', ref: 'node test.js' }], trail)
    expect(pass).toMatchObject({ id: 'ev_call_pass', type: 'command_output', source_event_seq: 9 })

    const [failOnly] = resolveEvidence([{ kind: 'command', ref: 'node test.js' }], trail.slice(0, 2))
    expect(failOnly).toMatchObject({ id: 'ev_call_fail', type: 'error_log', source_event_seq: 5 })
  })

  it('output 拿输出片段找回失败事件 → error_log', () => {
    const [draft] = resolveEvidence([{ kind: 'output', ref: 'FAIL: 期望 4549' }], trail)
    expect(draft).toMatchObject({ id: 'ev_call_fail', type: 'error_log', source_event_seq: 5 })
  })

  it('output 引用比轨迹输出更全（模型复述时补了上下文）→ 双向包含仍可解析', () => {
    // 轨迹输出是 ref 的一段子串：模型引用时把 ls 输出整段贴进 claim，
    // 与轨迹文本有轻微差异（漏/多一个头部行），双向包含保证不误判"编造来源"
    const trailWithShort = trail.map((r) => (r.toolUseId === 'call_fail' ? { ...r, text: '期望 4549' } : r))
    const [draft] = resolveEvidence([{ kind: 'output', ref: 'FAIL: 期望 4549\nexit code 1' }], trailWithShort)
    expect(draft.id).toBe('ev_call_fail')
    expect(draft.unresolved).toBeUndefined()
    expect(draft.source_event_seq).toBeDefined()
  })

  it('output 把多行输出压成一行并加括号注记（GLM 真实行为）→ 去标点后仍可解析', () => {
    const [draft] = resolveEvidence(
      [{ kind: 'output', ref: 'cat: missing.txt: No such file (Command exited with code 1)' }],
      [{ ...trail[0]!, toolUseId: 'call_fail2', failed: true, text: 'cat: missing.txt: No such file\n\nCommand exited with code 1' }],
    )
    expect(draft).toMatchObject({ type: 'error_log' })
    expect(draft.unresolved).toBeUndefined()
  })

  it('file ref 混入描述文字（"data.txt (read tool) → 内容"）→ 逐词尝试路径匹配', () => {
    const dataTrail = [...trail, { seq: 20, tool: 'Read', input: { path: 'data.txt' }, text: 'price: 199.5\n', failed: false, toolUseId: 'call_read_data' }]
    const [draft] = resolveEvidence([{ kind: 'file', ref: 'data.txt (read tool) → price: 199.5' }], dataTrail, '/tmp/w')
    expect(draft.unresolved).toBeUndefined()
    expect(draft.source_event_seq).toBe(20)
  })

  it('伪造的输出片段（轨迹里没有）依旧 unresolved', () => {
    const [draft] = resolveEvidence([{ kind: 'output', ref: 'root cause: 结账金额被四舍五入到分' }], trail)
    expect(draft).toMatchObject({ unresolved: true })
  })

  it('找不到定位：unresolved=true、无 source_event_seq、id 由定位派生（稳定）', () => {
    const first = resolveEvidence([{ kind: 'file', ref: 'src/never-read.js' }], trail, '/tmp/w')
    const again = resolveEvidence([{ kind: 'file', ref: 'src/never-read.js' }], trail, '/tmp/w')
    expect(first[0]).toEqual(again[0])
    expect(first[0]).toMatchObject({
      type: 'source_code',
      locator: 'file:src/never-read.js',
      unresolved: true,
    })
    expect(first[0]?.source_event_seq).toBeUndefined()
    expect(first[0]?.id).toMatch(/^ev_unresolved_/)

    expect(resolveEvidence([{ kind: 'command', ref: 'npm run nothing' }], trail)[0]).toMatchObject({
      type: 'command_output',
      unresolved: true,
    })
    expect(resolveEvidence([{ kind: 'output', ref: 'no such output' }], trail)[0]).toMatchObject({
      type: 'error_log',
      unresolved: true,
    })
  })
})

describe('parseClaimArgs', () => {
  it('合法参数：解析 claim 与证据定位', () => {
    const result = parseClaimArgs({
      claim_type: 'root_cause',
      content: '根因…',
      evidence: [{ kind: 'file', ref: 'pricing.js' }],
    })
    expect(result).toEqual({
      claim: {
        claim_type: 'root_cause',
        content: '根因…',
        evidence: [{ kind: 'file', ref: 'pricing.js' }],
      },
    })
  })

  it('evidence 可以省略', () => {
    expect(parseClaimArgs({ claim_type: 'root_cause', content: 'x' })).toEqual({
      claim: { claim_type: 'root_cause', content: 'x', evidence: [] },
    })
  })

  it.each([
    [null, '参数不是对象'],
    [{ content: 'x' }, '缺少 claim_type'],
    [{ claim_type: ' ', content: 'x' }, '缺少 claim_type'],
    [{ claim_type: 'root_cause' }, '缺少 content'],
    [{ claim_type: 'root_cause', content: 'x', evidence: 'pricing.js' }, 'evidence 必须是数组'],
    [{ claim_type: 'root_cause', content: 'x', evidence: ['pricing.js'] }, 'evidence[0] 不是对象'],
    [{ claim_type: 'root_cause', content: 'x', evidence: [{ kind: 'guess', ref: 'x' }] }, 'evidence[0].kind 必须是 file / command / output'],
    [{ claim_type: 'root_cause', content: 'x', evidence: [{ kind: 'file', ref: '  ' }] }, 'evidence[0].ref 不能为空'],
  ])('不合法参数报错：%j → %s', (raw, expected) => {
    const result = parseClaimArgs(raw)
    expect('error' in result && result.error).toBe(expected)
  })
})
