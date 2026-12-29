import { wilsonInterval } from './audit.js'
import type { Verdict } from './verify.js'

/**
 * R6 统计基础（PLAN §10 C / §11）：全部纯函数。
 *
 * - 配对二值用 McNemar 精确检验，不用独立样本比例检验（会高估显著性）
 * - 样本量 < 10 或零方差（McNemar 分母为 0）必须特判，不做检验
 * - 任何对比都报最小可检出差异；样本量不足明说「不可判定」
 * - 同一 case 跑 k 次报 pass^k（全过才算可靠）+ 方差
 */

export type RunOutcome = 'pass' | 'fail' | 'inconclusive'

/** VERIFIED / PARTIAL 算通过（与 audit 一致）；INCONCLUSIVE 单列，不当通过也不当失败 */
export function outcomeOf(verdict: Verdict): RunOutcome {
  if (verdict.status === 'VERIFIED' || verdict.status === 'PARTIAL') return 'pass'
  if (verdict.status === 'INCONCLUSIVE') return 'inconclusive'
  return 'fail'
}

/** 直接按命中数 / 分母求 Wilson 区间（复用 audit 的 95% 区间口径） */
export const wilsonIntervalFromRate = wilsonInterval

export interface PairedCase {
  id: string
  a: RunOutcome
  b: RunOutcome
  /** 可选：同一 case 的连续指标（耗时 / token / 工具调用数），用于配对 bootstrap */
  aMetric?: number
  bMetric?: number
  /** 可选：被评测主体（模型 / 版本），用于保序性 / 区分度 / 反转判断 */
  subject?: string
}

export interface PairCounts {
  /** 两组都通过 */
  bothPass: number
  /** 两组都失败 */
  bothFail: number
  /** 仅 A 通过（B 回归） */
  aOnly: number
  /** 仅 B 通过（A 回归 / B 改进） */
  bOnly: number
  /** 任一组 INCONCLUSIVE，不进入配对检验 */
  inconclusive: number
}

export interface McNemarResult {
  /** b = aOnly, c = bOnly（其中 n = b + c 是分母） */
  b: number
  c: number
  /** 双侧精确 p 值；零方差或样本不足时为 null */
  p: number | null
  significant: boolean
  reason: 'ok' | 'small-sample' | 'zero-variance'
}

export interface ConfidenceInterval {
  low: number
  high: number
}

/** Lanczos log-gamma，用于 log C(n,k)，避免大 n 下阶乘溢出 */
function lgamma(x: number): number {
  const g = 7
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ]
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x)
  const z = x - 1
  let a = c[0] ?? 0
  for (let i = 1; i < g + 2; i++) a += (c[i] ?? 0) / (z + i)
  const t = z + g + 0.5
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a)
}

function logChoose(n: number, k: number): number {
  return lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1)
}

function logSumExp(values: number[]): number {
  if (values.length === 0) return -Infinity
  const max = Math.max(...values)
  if (!Number.isFinite(max)) return -Infinity
  return max + Math.log(values.reduce((sum, v) => sum + Math.exp(v - max), 0))
}

/**
 * McNemar 双侧精确检验（二项检验，p = 0.5）。
 * 分母 b + c 为不一致对数；b + c = 0 时零方差，不能算 p 值。
 */
export function mcnemarExact(b: number, c: number, alpha = 0.05): McNemarResult {
  const n = b + c
  if (n === 0) return { b, c, p: null, significant: false, reason: 'zero-variance' }
  if (n < 10) return { b, c, p: null, significant: false, reason: 'small-sample' }
  const k = Math.min(b, c)
  const logTail = logSumExp(
    Array.from({ length: k + 1 }, (_, i) => logChoose(n, i) - n * Math.LN2),
  )
  const p = Math.min(1, 2 * Math.exp(logTail))
  return { b, c, p, significant: p < alpha, reason: 'ok' }
}

/** 标准正态分位数（Acklam 近似，供 alpha / power 可配时使用） */
export function normalQuantile(p: number): number {
  if (p <= 0 || p >= 1) return NaN
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239]
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1]
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783]
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416]
  const plow = 0.02425
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p))
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
  }
  if (p > 1 - plow) return -normalQuantile(1 - p)
  const q = p - 0.5
  const r = q * q
  return (((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
}

/**
 * 配对二值差异的 Newcombe hybrid Wilson 区间（diff = passRateB - passRateA = (b - c) / n）。
 * 比 Wald 区间在小样本 / 极端比例下更可靠。
 */
export function pairedDifferenceInterval(b: number, c: number, z = 1.96): ConfidenceInterval | null {
  const n = b + c
  if (n === 0) return null
  const [l01, u01] = wilsonInterval(b, n, z) ?? [0, 0]
  const [l10, u10] = wilsonInterval(c, n, z) ?? [0, 0]
  return { low: l01 - u10, high: u01 - l10 }
}

/**
 * 配对二值设计的最小可检出差异（alpha / power 可配）。
 *
 * 不假设两组相关性，按给定 baseline 与差异 delta 求「最大可能不一致率」dmax：
 * p01 ≤ min(1-pA, pB)、p10 ≤ min(pA, 1-pB)，对 ±delta 两个方向取最大。
 * 再对 delta = z * sqrt(dmax / n) 做二分求根。这样即使 baseline = 100%
 * 也不会像朴素 p̄(1-p̄) 迭代那样在边界塌缩成极小的 MDD。
 */
export function minimumDetectableDifference(
  n: number,
  baseline: number,
  alpha = 0.05,
  power = 0.8,
): number | null {
  if (n < 10) return null
  const z = normalQuantile(1 - alpha / 2) + normalQuantile(power)
  const base = Math.min(1, Math.max(0, baseline))
  const maxDiscordant = (delta: number): number => {
    const plus = Math.min(1 - base, base + delta) + Math.min(base, Math.max(0, 1 - base - delta))
    const minus = Math.min(1 - base, Math.max(0, base - delta)) + Math.min(base, 1 - base + delta)
    return Math.max(plus, minus)
  }
  let lo = 0
  let hi = Math.max(base, 1 - base)
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    const required = z * Math.sqrt(maxDiscordant(mid) / n)
    if (mid < required) lo = mid
    else hi = mid
  }
  return Math.min(1, (lo + hi) / 2)
}

/** 配对连续数据的 bootstrap 置信区间（固定种子，可复现） */
export function pairedBootstrapInterval(
  pairs: { a: number; b: number }[],
  iterations = 2000,
  alpha = 0.05,
  seed = 20261229,
): ConfidenceInterval | null {
  const n = pairs.length
  if (n < 10) return null
  let state = seed >>> 0
  const rand = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
  const diffs: number[] = []
  for (let it = 0; it < iterations; it++) {
    let sum = 0
    for (let i = 0; i < n; i++) {
      const picked = pairs[Math.floor(rand() * n)]
      if (picked !== undefined) sum += picked.b - picked.a
    }
    diffs.push(sum / n)
  }
  diffs.sort((x, y) => x - y)
  const lo = Math.floor((alpha / 2) * iterations)
  const hi = Math.min(iterations - 1, Math.ceil((1 - alpha / 2) * iterations) - 1)
  return { low: diffs[lo] ?? 0, high: diffs[hi] ?? 0 }
}

export interface ReliabilityResult {
  k: number
  cases: number
  /** 所有 k 次都通过的比例 */
  passAtK: number
  /** 每个 case 通过率的均值 */
  meanPassRate: number
  /** 每个 case 通过率的总体方差 */
  variance: number
}

/** 同一 case 跑 k 次：pass^k（全过才算可靠）+ 方差 */
export function reliabilityOfRuns(runs: RunOutcome[][]): ReliabilityResult | null {
  const valid = runs.filter((r) => r.length > 0 && r.every((o) => o !== 'inconclusive'))
  if (valid.length === 0) return null
  const k = valid[0]!.length
  if (!valid.every((r) => r.length === k)) return null
  const rates = valid.map((r) => r.filter((o) => o === 'pass').length / k)
  const allPass = valid.filter((r) => r.every((o) => o === 'pass')).length
  const mean = rates.reduce((s, r) => s + r, 0) / rates.length
  const variance = rates.reduce((s, r) => s + (r - mean) ** 2, 0) / rates.length
  return { k, cases: valid.length, passAtK: allPass / valid.length, meanPassRate: mean, variance }
}

export interface FailureCluster {
  checks: string[]
  count: number
  caseIds: string[]
}

export interface FailureClustering {
  byCheck: FailureCluster[]
  byPattern: FailureCluster[]
}

/** 失败聚类：按拦截 check 与 check 组合签名分组（完全确定性） */
export function clusterFailures(
  entries: { id: string; failingChecks: string[] }[],
): FailureClustering {
  const byCheck = new Map<string, string[]>()
  const byPattern = new Map<string, { checks: string[]; caseIds: string[] }>()
  for (const e of entries) {
    for (const checkId of e.failingChecks) {
      const list = byCheck.get(checkId) ?? []
      list.push(e.id)
      byCheck.set(checkId, list)
    }
    if (e.failingChecks.length > 0) {
      const checks = [...e.failingChecks].sort()
      const key = checks.join('+')
      const group = byPattern.get(key) ?? { checks, caseIds: [] }
      group.caseIds.push(e.id)
      byPattern.set(key, group)
    }
  }
  const sortGroups = <T extends { count: number }>(items: T[]): T[] =>
    items.sort((x, y) => y.count - x.count)
  return {
    byCheck: sortGroups(
      [...byCheck].map(([checkId, caseIds]) => ({
        checks: [checkId],
        count: caseIds.length,
        caseIds,
      })),
    ),
    byPattern: sortGroups(
      [...byPattern.values()].map((g) => ({ checks: g.checks, count: g.caseIds.length, caseIds: g.caseIds })),
    ),
  }
}

export function countPaired(cases: PairedCase[]): PairCounts {
  const counts: PairCounts = { bothPass: 0, bothFail: 0, aOnly: 0, bOnly: 0, inconclusive: 0 }
  for (const c of cases) {
    if (c.a === 'inconclusive' || c.b === 'inconclusive') {
      counts.inconclusive++
    } else if (c.a === 'pass' && c.b === 'pass') {
      counts.bothPass++
    } else if (c.a === 'fail' && c.b === 'fail') {
      counts.bothFail++
    } else if (c.a === 'pass') {
      counts.aOnly++
    } else {
      counts.bOnly++
    }
  }
  return counts
}
