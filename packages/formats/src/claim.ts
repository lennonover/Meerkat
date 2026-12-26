import { isLocatorKind, type EvidenceLocator } from './locate.js'

/** 约定：各 harness 的 claim 通道都暴露同名工具 report_claim */
export const CLAIM_TOOL_NAME = 'report_claim'

export interface ParsedClaim {
  claim_type: string
  content: string
  evidence: EvidenceLocator[]
}

export type ParseClaimResult = { claim: ParsedClaim } | { error: string }

/**
 * 校验 report_claim 调用参数。参数不合法时不静默丢弃 —— 调用方发 adapter.error，
 * 让报告能解释为什么这次执行没有 claim。
 */
export function parseClaimArgs(raw: unknown): ParseClaimResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: '参数不是对象' }
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.claim_type !== 'string' || obj.claim_type.trim() === '') {
    return { error: '缺少 claim_type' }
  }
  if (typeof obj.content !== 'string' || obj.content.trim() === '') {
    return { error: '缺少 content' }
  }

  const evidence: EvidenceLocator[] = []
  const rawEvidence = obj.evidence
  if (rawEvidence !== undefined) {
    if (!Array.isArray(rawEvidence)) return { error: 'evidence 必须是数组' }
    for (let i = 0; i < rawEvidence.length; i++) {
      const item: unknown = rawEvidence[i]
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        return { error: `evidence[${i}] 不是对象` }
      }
      const entry = item as Record<string, unknown>
      if (typeof entry.kind !== 'string' || !isLocatorKind(entry.kind)) {
        return { error: `evidence[${i}].kind 必须是 file / command / output` }
      }
      if (typeof entry.ref !== 'string' || entry.ref.trim() === '') {
        return { error: `evidence[${i}].ref 不能为空` }
      }
      evidence.push({ kind: entry.kind, ref: entry.ref })
    }
  }

  return { claim: { claim_type: obj.claim_type, content: obj.content, evidence } }
}
