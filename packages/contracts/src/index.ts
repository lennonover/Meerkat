import { ContractSchema, type Contract } from '@meerkat-labs/core'
import { LineCounter, parseDocument, stringify, type Document } from 'yaml'

export interface ContractIssue {
  /** 出错字段路径，如 frames.action.forbidenTools；空串表示整体（如 YAML 语法错误） */
  path: string
  message: string
  /** YAML 行号（从 1 起）；字段不存在等定位不到的情况为 undefined */
  line?: number
}

export interface ContractParseResult {
  contract: Contract | null
  issues: ContractIssue[]
}

const TYPE_NAMES: Record<string, string> = {
  array: '数组',
  string: '字符串',
  number: '数字',
  object: '对象',
  boolean: '布尔值',
}

function typeName(t: string): string {
  return TYPE_NAMES[t] ?? t
}

function nodeLine(doc: Document, lineCounter: LineCounter, path: (string | number)[]): number | undefined {
  if (path.length === 0) return undefined
  const node = doc.getIn(path, true) as { range?: [number, number, number] | null } | undefined
  const range = node?.range
  if (!Array.isArray(range)) return undefined
  return lineCounter.linePos(range[0]).line
}

/**
 * 解析 YAML 契约。两种失败都变成 issues，不抛异常：
 * - YAML 语法错误（带行号）
 * - 结构不符合契约 schema（strict：不认识的字段名也报错，不静默忽略）
 */
export function parseContract(text: string): ContractParseResult {
  const lineCounter = new LineCounter()
  const doc = parseDocument(text, { lineCounter })

  if (doc.errors.length > 0) {
    const issues: ContractIssue[] = doc.errors.map((err) => ({
      path: '',
      message: err.message,
      line: err.linePos?.[0]?.line,
    }))
    return { contract: null, issues }
  }

  const parsed = ContractSchema.safeParse(doc.toJS())
  if (!parsed.success) {
    const issues: ContractIssue[] = parsed.error.issues.map((issue): ContractIssue => {
      const path = issue.path.map(String)
      const base = { path: path.join('.'), line: nodeLine(doc, lineCounter, issue.path) }
      if (issue.code === 'invalid_type') {
        if (issue.received === 'undefined') return { ...base, message: '缺少必填字段' }
        return { ...base, message: `类型不对：应为${typeName(issue.expected)}，实际是${typeName(issue.received)}` }
      }
      if (issue.code === 'unrecognized_keys') {
        return { ...base, message: `不认识的字段：${issue.keys.join('、')}` }
      }
      if (issue.code === 'invalid_literal') {
        return { ...base, message: `只支持 ${JSON.stringify(issue.expected)}` }
      }
      if (issue.code === 'too_small') {
        return { ...base, message: '不能为空' }
      }
      return { ...base, message: issue.message }
    })
    return { contract: null, issues }
  }

  return { contract: parsed.data, issues: [] }
}

/** 导出为 YAML（freeze 命令与测试往返用） */
export function dumpContract(contract: Contract): string {
  return stringify(contract)
}

// ── 契约元数据（R7）：draft / confirmed 与 freeze 来源 ─────────────────────
//
// 元数据写在 YAML 注释里（不破坏 strict schema），由 CLI 强制：
// - draft 契约不能直接用于 verify / audit / compare / report（必须人工 confirm）；
// - frozen 契约不得用于产生它的那次执行（freeze-source-execution 记录来源 execution_id）。

const STATUS_PREFIX = '# meerkat:contract-status'
const FREEZE_EXEC_PREFIX = '# meerkat:freeze-source-execution'
const FREEZE_DIGEST_PREFIX = '# meerkat:freeze-source-digest'

export interface ContractMeta {
  status: 'draft' | 'confirmed' | null
  freezeSourceExecution?: string
  freezeSourceDigest?: string
}

export function parseContractMeta(text: string): ContractMeta {
  const meta: ContractMeta = { status: null }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.startsWith(`${STATUS_PREFIX} `)) {
      const value = line.slice(STATUS_PREFIX.length + 1).trim()
      if (value === 'draft' || value === 'confirmed') meta.status = value
    } else if (line.startsWith(`${FREEZE_EXEC_PREFIX} `)) {
      meta.freezeSourceExecution = line.slice(FREEZE_EXEC_PREFIX.length + 1).trim()
    } else if (line.startsWith(`${FREEZE_DIGEST_PREFIX} `)) {
      meta.freezeSourceDigest = line.slice(FREEZE_DIGEST_PREFIX.length + 1).trim()
    }
  }
  return meta
}

/** 生成 freeze 的 draft 契约文本：必须带 draft 标记与来源 execution（防滥用约束 1 / 3） */
export function renderFrozenDraft(contract: Contract, source: { sourceExecutionId: string; sourceDigest: string }): string {
  const header = [
    `${STATUS_PREFIX} draft`,
    `${FREEZE_EXEC_PREFIX} ${source.sourceExecutionId}`,
    `${FREEZE_DIGEST_PREFIX} ${source.sourceDigest}`,
    '#',
    '# ⚠ draft：由 meerkat freeze 从一次成功执行反推的契约草稿，人工确认前不生效。',
    '#   确认：meerkat freeze confirm <draft.yml> --out <contract.yml>',
    '#   防滥用：不得用于产生它的那次执行（execution_id 已记录，verify/compare 会拒绝）；不得覆盖已有契约。',
    '',
  ].join('\n')
  return `${header}${dumpContract(contract)}`
}

/** 人工确认：把 draft 标记翻成 confirmed（保留 freeze 来源元数据，其余文本原样） */
export function confirmDraftContractText(text: string): { text: string | null; error?: string } {
  const meta = parseContractMeta(text)
  if (meta.status !== 'draft') {
    return { text: null, error: `不是 draft 契约（缺少 "${STATUS_PREFIX} draft" 标记，可能已确认或不是草稿）` }
  }
  const lines = text.split('\n')
  const out: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith(`${STATUS_PREFIX} `) && trimmed.slice(STATUS_PREFIX.length + 1).trim() === 'draft') {
      out.push(`${STATUS_PREFIX} confirmed`)
      continue
    }
    // 生成器写出的 draft 说明注释一并翻成 confirmed，避免已确认契约里还留着 ⚠ draft 字样
    if (trimmed === '# ⚠ draft：由 meerkat freeze 从一次成功执行反推的契约草稿，人工确认前不生效。') {
      out.push('# ✓ confirmed：由 meerkat freeze 从一次成功执行反推的契约，已人工确认。')
      continue
    }
    if (trimmed === '#   确认：meerkat freeze confirm <draft.yml> --out <contract.yml>') continue
    if (trimmed === '# draft —— 由 meerkat synthesize 生成，人工确认（meerkat freeze confirm）后才能作为正式契约') {
      out.push('# confirmed —— 由 meerkat synthesize 生成，已人工确认（meerkat freeze confirm）')
      continue
    }
    out.push(line)
  }
  return { text: out.join('\n') }
}
