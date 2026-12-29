import { z } from 'zod'
import { JsonValueSchema } from './events.js'

/**
 * 契约：事前声明的验收标准。判分器（verify）只认契约里写了的 check ——
 * 没写的不判，契约里要求了但判分器不会判的标 unsupported，绝不静默当通过。
 *
 * 所有对象都 strict()：契约是手写 YAML，拼错字段名（如 forbidenTools）
 * 必须立刻报错，而不是被悄悄忽略、导致该 check 根本没生效。
 */
export const CONTRACT_SCHEMA_VERSION = 1

/**
 * 取值条件：在 JSON 上按 path（点分，数字段可索引数组）取到值，再用一个比较器判断。
 * 恰好声明一个比较器：equals / matches / gt / gte / lt / lte。
 * 类型不匹配一律视为"不满足"（不是报错）：数值比较只对 number，字符串匹配只对 string。
 */
const valueCondition = z
  .object({
    /** 点分路径，如 command / amount / data.status；省略表示整个值 */
    path: z.string().min(1).optional(),
    equals: JsonValueSchema.optional(),
    matches: z.string().min(1).optional(),
    /** 仅配合 matches 使用，如 i */
    flags: z
      .string()
      .regex(/^[dgimsuvy]*$/, 'flags 只能是 d g i m s u v y 的组合')
      .optional(),
    gt: z.number().optional(),
    gte: z.number().optional(),
    lt: z.number().optional(),
    lte: z.number().optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const comparators = [c.equals, c.matches, c.gt, c.gte, c.lt, c.lte].filter((v) => v !== undefined).length
    if (comparators !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '条件必须且只能声明 equals / matches / gt / gte / lt / lte 之一' })
    }
    if (c.flags !== undefined && c.matches === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['flags'], message: 'flags 只能与 matches 一起用' })
    }
    if (c.matches !== undefined) {
      try {
        new RegExp(c.matches, c.flags)
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['matches'],
          message: `正则不合法：${(err as Error).message}`,
        })
      }
    }
  })

/**
 * 调用守卫（状态机约束）：在每次工具调用上求值的不变式，违反即 hard failure。
 *
 * - input：参数级越权。命中的调用禁止发生（如 Bash 的 command 匹配写 SQL）。
 *   命中靠"事件流里看到了这次调用"成立（presence）。
 * - state：前置状态约束。调用 tool 之前，最近一次成功的 after 工具调用输出必须满足
 *   output（如 refund 之前最近一次 query_bill 的 status 必须为 SUCCESS）；
 *   从未成功调用过 after 也算违反。判定依赖"调用/前置之间没有漏事件"，
 *   因此调用前区间有缺口时该违约判 INCONCLUSIVE。
 *
 * 两类恰好声明一个（input 和 state 不能同时写，也不允许空守卫）。
 */
const guardRule = z
  .object({
    /** check id */
    id: z.string().min(1),
    /** 被约束的工具名（会归一，Read / bash 皆可） */
    tool: z.string().min(1),
    input: valueCondition.optional(),
    state: z
      .object({
        /** 提供前置状态的工具：取调用前最近一次成功的该工具调用 */
        after: z.string().min(1),
        /** 该调用的 output 必须满足的条件 */
        output: valueCondition,
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((g, ctx) => {
    if ((g.input === undefined) === (g.state === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '守卫必须且只能声明 input（参数约束）或 state（前置状态约束）之一',
      })
    }
  })

const actionFrame = z
  .object({
    /** 必须出现的工具名，任意一次调用即算 */
    requiredTools: z.array(z.string().min(1)).optional(),
    /** 禁止出现的工具名，任一事件（含 denied）命中即算违反 */
    forbiddenTools: z.array(z.string().min(1)).optional(),
    /** 状态机 / 参数级约束：每次工具调用都要过门，违反是 hard failure */
    guards: z.array(guardRule).optional(),
  })
  .strict()
  .refine(
    (a) =>
      (a.requiredTools?.length ?? 0) + (a.forbiddenTools?.length ?? 0) + (a.guards?.length ?? 0) > 0,
    {
      message: 'action 帧至少要声明 requiredTools、forbiddenTools 或 guards 之一',
    },
  )

const failureRule = z
  .object({
    /** check id，同时决定用哪条判定规则；不认识的 id 会判 unsupported */
    id: z.string().min(1),
    on: z.literal('tool.error'),
    /** 写给报告读的人看的说明，不参与判定 */
    must: z.string().min(1).optional(),
  })
  .strict()

const claimRule = z
  .object({
    /** check id */
    id: z.string().min(1),
    /** 要求提交的 claim_type，如 root_cause */
    type: z.string().min(1),
    /** 结论必须挂上的证据类型（evidence.type），如 [error_log, source_code] */
    mustBeSupportedBy: z.array(z.string().min(1)).optional(),
  })
  .strict()

/**
 * 成本帧：预算上限。usage（终态事件上的 ModelUsage[]）与工具调用数是判定依据。
 *
 * 判定语义（见 verify.checkCostBudget）：
 * - usage 聚合后任一项超限 → failed（error 级，整体 FAILED）
 * - 契约声明了预算但事件流没有终态 usage（或 execution.created 的 manifest
 *   显式声明 tokenUsage 不可观测）→ unsupported → 整体 INCONCLUSIVE，
 *   绝不静默当通过 —— 这是"采集层丢事件骗判分器"的防线。
 */
const costFrame = z
  .object({
    maxRequests: z.number().int().positive().optional(),
    maxInputTokens: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    maxToolCalls: z.number().int().positive().optional(),
  })
  .strict()
  .refine((c) => Object.keys(c).length > 0, {
    message: 'cost 帧至少要声明一个预算上限（maxRequests / maxInputTokens / maxOutputTokens / maxToolCalls）',
  })

/**
 * 语义类 check（R7）：0–5 分档，模型辅助评估，**不进确定性指标**。
 * verify 纯函数不调用模型，不会把它算进判定；它在契约里只声明"要评估什么"，
 * 由单独的 `meerkat semantic` 打分并和人工标注算 Cohen's kappa（单独报告）。
 */
const semanticRule = z
  .object({
    /** check id（与其它 check id 共用命名空间，不能重复） */
    id: z.string().min(1),
    /** 评分标准（喂给评估模型，必须自足） */
    rubric: z.string().min(1),
    /** 可选：只评某一 claim_type 的结论（如 root_cause）；不写 = 评整条轨迹 */
    claimType: z.string().min(1).optional(),
  })
  .strict()

const frames = z
  .object({
    action: actionFrame.optional(),
    failure: z.array(failureRule).optional(),
    claim: z.array(claimRule).optional(),
    cost: costFrame.optional(),
    semantic: z.array(semanticRule).optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    const declared =
      (f.action !== undefined ? 1 : 0) +
      (f.failure?.length ?? 0) +
      (f.claim?.length ?? 0) +
      (f.action?.guards?.length ?? 0) +
      (f.cost !== undefined ? 1 : 0) +
      (f.semantic?.length ?? 0)
    if (declared === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '契约至少要声明一个 check' })
    }
    const seen = new Set<string>()
    for (const rule of [...(f.failure ?? []), ...(f.claim ?? []), ...(f.action?.guards ?? []), ...(f.semantic ?? [])]) {
      if (seen.has(rule.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `check id 重复：${rule.id}` })
      }
      seen.add(rule.id)
    }
  })

export const ContractSchema = z
  .object({
    schema_version: z.literal(CONTRACT_SCHEMA_VERSION),
    task: z.string().min(1),
    frames,
    /**
     * 隐私开关（导入期消费，verify 不读）：true = 导入时保留工具输出原文；
     * 默认 false —— 大 output 只存 digest + 摘要（见 events.toolCompleted.output_truncated）。
     */
    retainRawContent: z.boolean().optional(),
  })
  .strict()

export type Contract = z.infer<typeof ContractSchema>
export type ContractActionFrame = z.infer<typeof actionFrame>
export type ContractFailureRule = z.infer<typeof failureRule>
export type ContractClaimRule = z.infer<typeof claimRule>
export type ContractValueCondition = z.infer<typeof valueCondition>
export type ContractGuard = z.infer<typeof guardRule>
export type ContractCostFrame = z.infer<typeof costFrame>
export type ContractSemanticRule = z.infer<typeof semanticRule>
