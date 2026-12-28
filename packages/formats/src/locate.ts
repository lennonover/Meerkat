import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

/**
 * 证据定位解析（两个 harness 共用）。
 *
 * Agent 在 report_claim 里交的不是 evidence id / digest（它拿不到，也不可信），
 * 而是**可复核的定位**：file / command / output。导入器拿定位回查轨迹里
 * 已经发生过的工具调用，找到才生成带 source_event_seq 的证据；找不到就记
 * unresolved —— 等价于"声称看过但轨迹里没有"，判分器按编造来源判 hard failure。
 */
export type LocatorKind = 'file' | 'command' | 'output'

export interface EvidenceLocator {
  kind: LocatorKind
  ref: string
}

/** 轨迹里已经发生的一次工具调用（结果已到），按发生顺序追加 */
export interface TrailRecord {
  seq: number
  tool: string
  input: unknown
  /** 结果文本：成功是输出，失败是报错 */
  text: string
  failed: boolean
  toolUseId: string
}

export interface EvidenceDraft {
  id: string
  type: string
  digest: string
  summary: string
  locator: string
  source_event_seq?: number
  unresolved?: boolean
}

export const LOCATOR_KINDS: readonly LocatorKind[] = ['file', 'command', 'output']

export function isLocatorKind(value: string): value is LocatorKind {
  return (LOCATOR_KINDS as readonly string[]).includes(value)
}

export function digestText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function locatorText(loc: EvidenceLocator): string {
  return `${loc.kind}:${loc.ref}`
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** 工具输入里的文件路径：Claude Code 用 file_path，pi 用 path */
function filePathsOf(input: unknown): string[] {
  const rec = asRecord(input)
  if (rec === undefined) return []
  const paths: string[] = []
  for (const key of ['path', 'file_path', 'filePath']) {
    const value = rec[key]
    if (typeof value === 'string') paths.push(value)
  }
  return paths
}

function commandOf(input: unknown): string | undefined {
  const rec = asRecord(input)
  return typeof rec?.command === 'string' ? rec.command : undefined
}

/**
 * 路径匹配：agent 通常写相对路径（pricing.js），事件里可能是绝对路径。
 * 先按 cwd 解析成同一基准比较，再允许后缀段匹配（"src/a.js" 匹配 "/x/src/a.js"）。
 */
export function pathMatches(candidate: string, ref: string, cwd?: string): boolean {
  if (candidate === ref) return true
  if (cwd !== undefined && resolve(cwd, candidate) === resolve(cwd, ref)) return true
  const cleanCandidate = candidate.replace(/^\.\//, '')
  const cleanRef = ref.replace(/^\.\//, '')
  if (cleanCandidate === cleanRef) return true
  if (cleanRef !== '' && cleanCandidate.endsWith(`/${cleanRef}`)) return true
  return false
}

function findLast<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item !== undefined && predicate(item)) return item
  }
  return undefined
}

function matchTrail(loc: EvidenceLocator, trail: readonly TrailRecord[], cwd?: string): TrailRecord | undefined {
  if (loc.kind === 'file') {
    const direct = findLast(
      trail,
      (r) => r.tool === 'Read' && filePathsOf(r.input).some((p) => pathMatches(p, loc.ref, cwd)),
    )
    if (direct !== undefined) return direct
    // agent 可能在 ref 里混入描述（"data.txt (read tool) → ..."）：逐词尝试路径匹配。
    // 仍然要求轨迹里真实存在一次 Read 到该路径——伪造的路径不会在轨迹里出现。
    return findLast(
      trail,
      (r) =>
        r.tool === 'Read' &&
        filePathsOf(r.input).some((p) =>
          loc.ref
            .split(/[\s(),;]+/)
            .some((token) => token.length > 1 && pathMatches(p, token, cwd)),
        ),
    )
  }
  if (loc.kind === 'command') {
    return findLast(trail, (r) => r.tool === 'Bash' && (commandOf(r.input)?.includes(loc.ref) ?? false))
  }
  // output 定位：agent 引用工具输出时几乎必然有格式差异（把多行错误压成一行、
  // 补上"→ 结果"的说明、丢掉尾部换行、加括号注记）。先做空白归一化的双向包含，
  // 再退到"去标点后比较"——伪造的输出不可能逐字复述真实轨迹的字符序列，
  // "编造来源"的判定语义不变。
  const refNorm = loc.ref.replace(/\s+/g, ' ').trim()
  if (refNorm === '') return undefined
  const refBare = loc.ref.replace(/[^\p{L}\p{N}]+/gu, '')
  const refBareLoose = refBare.length >= 16 ? refBare : ''
  return findLast(trail, (r) => {
    const textNorm = r.text.replace(/\s+/g, ' ').trim()
    if (textNorm === '') return false
    if (textNorm.includes(refNorm) || refNorm.includes(textNorm)) return true
    if (refBareLoose !== '') {
      const textBare = r.text.replace(/[^\p{L}\p{N}]+/gu, '')
      return textBare.includes(refBareLoose) || refBareLoose.includes(textBare)
    }
    return false
  })
}

function resolvedDraft(loc: EvidenceLocator, hit: TrailRecord): EvidenceDraft {
  const type = loc.kind === 'file' ? 'source_code' : hit.failed ? 'error_log' : 'command_output'
  return {
    id: `ev_${hit.toolUseId}`,
    type,
    digest: digestText(hit.text),
    summary: `${hit.tool} ${loc.ref}`,
    locator: locatorText(loc),
    source_event_seq: hit.seq,
  }
}

function unresolvedDraft(loc: EvidenceLocator): EvidenceDraft {
  const locator = locatorText(loc)
  return {
    id: `ev_unresolved_${digestText(locator).slice(0, 8)}`,
    type: loc.kind === 'file' ? 'source_code' : loc.kind === 'command' ? 'command_output' : 'error_log',
    digest: digestText(locator),
    summary: `${locator}（无法在轨迹中定位）`,
    locator,
    unresolved: true,
  }
}

/**
 * 把一组定位解析成证据草稿（与 locators 同序）。
 * 同一个工具调用被多条定位引用时草稿 id 相同，调用方按 id 去重后再发 evidence.added。
 */
export function resolveEvidence(
  locators: readonly EvidenceLocator[],
  trail: readonly TrailRecord[],
  cwd?: string,
): EvidenceDraft[] {
  return locators.map((loc) => {
    const hit = matchTrail(loc, trail, cwd)
    return hit === undefined ? unresolvedDraft(loc) : resolvedDraft(loc, hit)
  })
}
