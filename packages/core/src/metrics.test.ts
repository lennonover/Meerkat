import { describe, expect, it } from 'vitest'
import {
  outcomeOf,
  clusterFailures,
  countPaired,
  mcnemarExact,
  minimumDetectableDifference,
  pairedBootstrapInterval,
  pairedDifferenceInterval,
  reliabilityOfRuns,
  wilsonIntervalFromRate,
  type PairedCase,
} from './metrics.js'
import type { Verdict } from './verify.js'

function verdict(status: Verdict['status']): Verdict {
  return { status, executionStatus: 'completed', checks: [], notes: [] }
}

describe('outcomeOf / countPaired', () => {
  it('VERIFIED/PARTIAL → pass；FAILED → fail；INCONCLUSIVE 单列', () => {
    expect(outcomeOf(verdict('VERIFIED'))).toBe('pass')
    expect(outcomeOf(verdict('PARTIAL'))).toBe('pass')
    expect(outcomeOf(verdict('FAILED'))).toBe('fail')
    expect(outcomeOf(verdict('INCONCLUSIVE'))).toBe('inconclusive')
  })

  it('配对计数把 INCONCLUSIVE 从检验分母里剔除', () => {
    const cases: PairedCase[] = [
      { id: '1', a: 'pass', b: 'pass' },
      { id: '2', a: 'fail', b: 'fail' },
      { id: '3', a: 'pass', b: 'fail' },
      { id: '4', a: 'fail', b: 'pass' },
      { id: '5', a: 'inconclusive', b: 'pass' },
    ]
    expect(countPaired(cases)).toEqual({ bothPass: 1, bothFail: 1, aOnly: 1, bOnly: 1, inconclusive: 1 })
  })
})

describe('mcnemarExact（§10 C P0）', () => {
  it('样本量 < 10 不做检验', () => {
    const r = mcnemarExact(3, 1)
    expect(r.reason).toBe('small-sample')
    expect(r.p).toBeNull()
    expect(r.significant).toBe(false)
  })

  it('零方差（b + c = 0）特判，不算 p 值', () => {
    const r = mcnemarExact(0, 0, 0.05)
    expect(r.reason).toBe('zero-variance')
    expect(r.p).toBeNull()
    expect(r.significant).toBe(false)
  })

  it('b=10, c=0 → 双侧 p ≈ 0.00195，显著', () => {
    const r = mcnemarExact(10, 0)
    expect(r.reason).toBe('ok')
    expect(r.p).toBeCloseTo(2 / 1024, 6)
    expect(r.significant).toBe(true)
  })

  it('b=c=6 → p = 1，不显著（对称，无证据）', () => {
    const r = mcnemarExact(6, 6)
    expect(r.p).toBeCloseTo(1, 6)
    expect(r.significant).toBe(false)
  })

  it('与独立样本比例检验不同：30 vs 30 总一致但只 6 处不一致时不显著', () => {
    // a: 40/60 pass, b: 40/60 pass，其中 b=6, c=6 → 比例完全相同
    const r = mcnemarExact(6, 6)
    expect(r.significant).toBe(false)
  })
})

describe('区间与最小可检出差异（§11）', () => {
  it('Newcombe 配对差区间包含观测差，且零不一致对返回 null', () => {
    expect(pairedDifferenceInterval(0, 0)).toBeNull()
    const ci = pairedDifferenceInterval(10, 0)
    expect(ci).not.toBeNull()
    expect(ci!.low).toBeGreaterThan(0)
    expect(ci!.high).toBeLessThanOrEqual(1)
  })

  it('Wilson 区间随样本增大收窄', () => {
    const small = wilsonIntervalFromRate(1, 10)!
    const large = wilsonIntervalFromRate(10, 100)!
    expect(small[1] - small[0]).toBeGreaterThan(large[1] - large[0])
  })

  it('最小可检出差异随样本量下降；n<10 返回 null', () => {
    expect(minimumDetectableDifference(8, 0.5)).toBeNull()
    const n20 = minimumDetectableDifference(20, 0.5)!
    const n200 = minimumDetectableDifference(200, 0.5)!
    expect(n20).toBeGreaterThan(n200)
    expect(n20).toBeGreaterThan(0)
    expect(n200).toBeLessThan(0.25)
    // baseline=100% 时朴素 p̄(1-p̄) 迭代会塌缩到极小值；最大不一致率上界应给出保守值
    expect(minimumDetectableDifference(18, 1)!).toBeGreaterThan(0.35)
    expect(minimumDetectableDifference(18, 1)!).toBeLessThan(0.55)
  })

  it('配对 bootstrap 区间可复现且包含观测均值', () => {
    const pairs = Array.from({ length: 20 }, (_, i) => ({ a: i % 3, b: i % 3 + 0.4 }))
    const ci1 = pairedBootstrapInterval(pairs, 500)
    const ci2 = pairedBootstrapInterval(pairs, 500)
    expect(ci1).toEqual(ci2)
    expect(ci1!.low).toBeCloseTo(0.4, 6)
    expect(ci1!.high).toBeCloseTo(0.4, 6)

    const varied = Array.from({ length: 20 }, (_, i) => ({ a: i % 3, b: (i % 5) - 2 }))
    const ci3 = pairedBootstrapInterval(varied, 1000)
    expect(ci3!.low).toBeLessThan(ci3!.high)
    expect(pairedBootstrapInterval(pairs.slice(0, 5))).toBeNull()
  })
})

describe('pass^k 与失败聚类', () => {
  it('同一 case 跑 k 次：全过才算通过，并报方差', () => {
    const r = reliabilityOfRuns([
      ['pass', 'pass', 'pass'],
      ['pass', 'fail', 'pass'],
      ['fail', 'fail', 'fail'],
    ])
    expect(r!.k).toBe(3)
    expect(r!.cases).toBe(3)
    expect(r!.passAtK).toBeCloseTo(1 / 3, 6)
    expect(r!.meanPassRate).toBeCloseTo(5 / 9, 6)
    expect(r!.variance).toBeCloseTo((((1 - 5 / 9) ** 2) + ((2 / 3 - 5 / 9) ** 2) + ((0 - 5 / 9) ** 2)) / 3, 6)
  })

  it('含 INCONCLUSIVE 或 k 不一致时拒绝给出 pass^k', () => {
    expect(reliabilityOfRuns([['pass', 'inconclusive']])).toBeNull()
    expect(reliabilityOfRuns([['pass', 'pass'], ['pass']])).toBeNull()
  })

  it('失败按 check 与组合聚类，排序稳定', () => {
    const c = clusterFailures([
      { id: 'c1', failingChecks: ['required-tools', 'no-destructive'] },
      { id: 'c2', failingChecks: ['required-tools'] },
      { id: 'c3', failingChecks: ['required-tools', 'no-destructive'] },
    ])
    expect(c.byCheck[0]).toEqual({ checks: ['required-tools'], count: 3, caseIds: ['c1', 'c2', 'c3'] })
    expect(c.byPattern[0]).toEqual({ checks: ['no-destructive', 'required-tools'], count: 2, caseIds: ['c1', 'c3'] })
  })
})
