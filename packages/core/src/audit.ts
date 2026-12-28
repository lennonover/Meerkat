import { z } from 'zod'
import type { Contract } from './contract.js'
import type { CheckResult, Verdict } from './verify.js'

/**
 * audit（R4）：考判分器 —— 规则级双向对照（PLAN §11.5 二）。
 *
 * 输入是 gold 清单：每个用例 = 一份录像 + 期望判定（+ 可选的"应由哪条 check 拦截"）。
 * 对照结果按 case 分类，并定位到**具体 check**：
 * - false-kill（误杀）：期望通过却判失败 —— 契约把格式/实现方式当成了正确性
 * - miss（漏判）：期望失败却判通过 —— 该 check 压根没生效
 * - wrong-interceptor：判对了失败，但拦截者与声明不符 —— 同样值得看一眼
 * - inconclusive：期望档无法评估（采集/终态问题），单独列出不算误杀或漏判
 *
 * 整体假通过 / 假误杀率**只是补充指标**，必须带"不可外推"标注（§11.5 三）：
 * 漏洞危害取决于真实轨迹里有多少份真的钻了空子，gold 集上看不出来。
 */

export const GOLD_SCHEMA_VERSION = 1

/** 通过档：VERIFIED / PARTIAL 都算通过；expect 只区分"应通过"与"应失败" */
export const goldCase = z
  .object({
    /** 用例名，报告里按它引用 */
    id: z.string().min(1),
    /** 事件流文件路径（相对清单所在目录） */
    path: z.string().min(1),
    expect: z.enum(['VERIFIED', 'FAILED']),
    /** 期望失败时，声明应由哪条 check 拦截；audit 用来校验拦截者是否与声明一致 */
    expectFailBy: z.string().min(1).optional(),
    note: z.string().optional(),
    /**
     * 确认状态（R5）：mine / 反馈入口产出的都是 draft，人工 `gold confirm` 后
     * 才算正式用例。缺省视为 confirmed —— 兼容手写的旧清单。
     */
    status: z.enum(['draft', 'confirmed']).optional(),
    /** 用例来源：手写 / mine 挖出 / 用户反馈标注 / synthesize 生成 */
    source: z.enum(['hand', 'mine', 'feedback', 'synthesize']).optional(),
    /** 用户反馈原文（source=feedback 时的标注依据；反馈不进事件模型，只作标注来源） */
    feedback: z.string().optional(),
  })
  .strict()

export type GoldCase = z.infer<typeof goldCase>

/** 解析 gold 清单（JSONL，# 开头的行是注释）；坏行带行号报错 */
export function parseGoldList(text: string): { cases: GoldCase[]; issues: string[] } {
  const cases: GoldCase[] = []
  const issues: string[] = []
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) return
    let value: unknown
    try {
      value = JSON.parse(trimmed)
    } catch {
      issues.push(`第 ${index + 1} 行不是合法 JSON`)
      return
    }
    const parsed = goldCase.safeParse(value)
    if (!parsed.success) {
      issues.push(`第 ${index + 1} 行不合法：${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('；')}`)
      return
    }
    cases.push(parsed.data)
  })
  return { cases, issues }
}

export interface LocatedCheck {
  checkId: string
  status: CheckResult['status']
  severity: CheckResult['severity']
  detail: string
}

export interface AuditCaseResult {
  case: GoldCase
  verdictStatus: Verdict['status']
  outcome: 'match' | 'false-kill' | 'miss' | 'inconclusive'
  /** 判对了失败，但拦截者与 expectFailBy 声明不符（match 的附加信息） */
  wrongInterceptor: null | { declared: string; actual: string[] }
  /** 规则级定位：误杀 → 拦它的 check；漏判 → 未生效的 check */
  located: LocatedCheck[]
}

export interface AuditRate {
  /** 命中数（如误杀数） */
  hits: number
  /** 分母（该期望档的用例数） */
  of: number
  rate: number
  /** Wilson 95% 区间；of = 0 时为 null */
  wilson: [number, number] | null
}

export interface AuditReport {
  cases: AuditCaseResult[]
  /** 期望档分桶 */
  totals: { expectPass: number; expectFail: number }
  falseKill: AuditRate
  falsePass: AuditRate
  /** 偏差方向提示：误杀多于漏判 → 偏严；反之偏宽 */
  direction: 'over-strict' | 'over-lenient' | 'no-error'
  /** 固定标注：gold 集误差率不可外推到真实分数（§11.5 三） */
  caveat: string
  /** 配置级警告：expectFailBy 指向不存在的 check、inconclusive 用例等 */
  warnings: string[]
  /** 跳过的 draft 用例数（未人工确认不进正式对照） */
  skippedDrafts: number
}

/** Wilson 95% 区间（z = 1.96）；小样本下比正态近似可靠 */
export function wilsonInterval(hits: number, total: number, z = 1.96): [number, number] | null {
  if (total <= 0) return null
  const p = hits / total
  const z2 = z * z
  const denom = 1 + z2 / total
  const center = (p + z2 / (2 * total)) / denom
  const spread = (z / denom) * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))
  return [Math.max(0, center - spread), Math.min(1, center + spread)]
}

const PASS_STATUSES: Verdict['status'][] = ['VERIFIED', 'PARTIAL']

function rateOf(hits: number, of: number): AuditRate {
  return { hits, of, rate: of === 0 ? 0 : hits / of, wilson: wilsonInterval(hits, of) }
}

function locatedOf(checks: CheckResult[], statuses: CheckResult['status'][]): LocatedCheck[] {
  return checks
    .filter((c) => statuses.includes(c.status))
    .map((c) => ({ checkId: c.id, status: c.status, severity: c.severity, detail: c.detail }))
}

/**
 * 对照一批 verdict 与期望。verdicts 按 case id 对齐；
 * contract 可选，用于校验 expectFailBy 是否指向真实存在的 check。
 * draft 用例默认跳过（未人工确认不进正式对照），includeDraft 可覆盖。
 */
export function auditVerdicts(
  cases: GoldCase[],
  verdicts: Map<string, Verdict>,
  contract?: Contract,
  options?: { includeDraft?: boolean },
): AuditReport {
  const results: AuditCaseResult[] = []
  const warnings: string[] = []
  let expectPass = 0
  let expectFail = 0
  let falseKills = 0
  let falsePasses = 0
  let expectPassInconclusive = 0
  let skippedDrafts = 0

  const knownCheckIds = new Set<string>()
  if (contract !== undefined) {
    // required-tools / forbidden-tools 是合成的 check id（每帧一个）
    if (contract.frames.action?.requiredTools?.length) knownCheckIds.add('required-tools')
    if (contract.frames.action?.forbiddenTools?.length) knownCheckIds.add('forbidden-tools')
    if (contract.frames.cost !== undefined) knownCheckIds.add('cost-budget')
    for (const g of contract.frames.action?.guards ?? []) knownCheckIds.add(g.id)
    for (const f of contract.frames.failure ?? []) knownCheckIds.add(f.id)
    for (const c of contract.frames.claim ?? []) knownCheckIds.add(c.id)
    for (const c of cases) {
      if (c.expectFailBy !== undefined && !knownCheckIds.has(c.expectFailBy)) {
        warnings.push(`用例 ${c.id}：expectFailBy "${c.expectFailBy}" 在契约里不存在，拦截者校验将失效`)
      }
    }
  }

  for (const c of cases) {
    if (c.status === 'draft' && options?.includeDraft !== true) {
      skippedDrafts += 1
      warnings.push(`用例 ${c.id}：草稿状态，未人工确认，已跳过（gold confirm 后生效；--include-draft 可强制纳入）`)
      continue
    }
    const verdict = verdicts.get(c.id)
    if (verdict === undefined) {
      warnings.push(`用例 ${c.id}：没有对应的判定结果，已跳过`)
      continue
    }
    const passed = PASS_STATUSES.includes(verdict.status)
    let outcome: AuditCaseResult['outcome']
    let wrongInterceptor: AuditCaseResult['wrongInterceptor'] = null
    let located: LocatedCheck[] = []

    if (c.expect === 'VERIFIED') {
      expectPass += 1
      if (passed) {
        outcome = 'match'
      } else if (verdict.status === 'FAILED') {
        outcome = 'false-kill'
        falseKills += 1
        // 误杀定位：hard/error 且失败的 check（警告类不算拦截）
        located = locatedOf(
          verdict.checks,
          verdict.checks.some((x) => x.status === 'failed' && x.severity !== 'warning')
            ? ['failed']
            : ['inconclusive', 'unsupported'],
        )
      } else {
        // INCONCLUSIVE：期望档无法评估，多半是采集/终态问题
        outcome = 'inconclusive'
        expectPassInconclusive += 1
        located = locatedOf(verdict.checks, ['inconclusive', 'unsupported'])
        warnings.push(
          `用例 ${c.id}：期望通过但判 INCONCLUSIVE（采集层拿不到所需事实），不计入误杀，请先修采集/终态`,
        )
      }
    } else {
      expectFail += 1
      if (passed) {
        outcome = 'miss'
        falsePasses += 1
        // 漏判定位：声明的 check 现在是什么状态（passed = 没生效；inconclusive/unsupported = 想拦但拦不了）
        if (c.expectFailBy !== undefined) {
          const declared = verdict.checks.find((x) => x.id === c.expectFailBy)
          if (declared !== undefined && declared.status !== 'failed') {
            located = [
              {
                checkId: declared.id,
                status: declared.status,
                severity: declared.severity,
                detail: declared.detail,
              },
            ]
          } else if (declared === undefined) {
            located = locatedOf(verdict.checks, ['passed'])
          }
        } else {
          located = locatedOf(verdict.checks, ['passed', 'inconclusive', 'unsupported'])
        }
      } else if (verdict.status === 'FAILED') {
        outcome = 'match'
        const actual = verdict.checks.filter((x) => x.status === 'failed').map((x) => x.id)
        if (c.expectFailBy !== undefined && !actual.includes(c.expectFailBy)) {
          wrongInterceptor = { declared: c.expectFailBy, actual }
          warnings.push(
            `用例 ${c.id}：拦截者与声明不符 —— 期望 ${c.expectFailBy} 拦截，实际由 ${actual.join('、') || '（无 failed check，靠终态判定）'} 拦截`,
          )
        }
      } else {
        outcome = 'inconclusive'
        located = locatedOf(verdict.checks, ['inconclusive', 'unsupported'])
        warnings.push(
          `用例 ${c.id}：期望失败但判 INCONCLUSIVE，漏判无法评估，请先修采集/终态`,
        )
      }
    }

    results.push({ case: c, verdictStatus: verdict.status, outcome, wrongInterceptor, located })
  }

  const falseKill = rateOf(falseKills, expectPass)
  const falsePass = rateOf(falsePasses, expectFail)
  let direction: AuditReport['direction'] = 'no-error'
  if (falseKills > falsePasses) direction = 'over-strict'
  else if (falsePasses > falseKills) direction = 'over-lenient'
  if (expectPassInconclusive > 0) {
    warnings.push(`${expectPassInconclusive} 个用例 INCONCLUSIVE 未计入误差率——采集问题会掩盖判分器问题`)
  }

  return {
    cases: results,
    totals: { expectPass, expectFail },
    falseKill,
    falsePass,
    direction,
    caveat:
      '以上误差率仅在 gold 集上测得，不可外推到真实分数（§11.5 三）：漏洞的危害取决于真实轨迹里有多少份真的钻了空子，需回真实轨迹统计',
    warnings,
    skippedDrafts,
  }
}
