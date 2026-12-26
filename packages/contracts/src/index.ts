import { ContractSchema, type Contract } from '@meerkat/core'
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
