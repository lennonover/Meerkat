import type { Event } from '@meerkat-labs/core'
import type { RedactionRules } from './util.js'

export interface ImportResult {
  events: Event[]
  notes: string[]
}

export interface ImportOptions {
  /** 工具 output 序列化后超过该字符数只存 digest + 摘要；不传 = 保留原文 */
  maxOutputChars?: number
  /** 脱敏规则；提供后 prompt / input / output / error / claim 内容逐值应用 */
  redact?: RedactionRules
}
