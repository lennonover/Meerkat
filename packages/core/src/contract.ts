import { z } from 'zod'

/**
 * 契约：事前声明的验收标准。判分器（verify）只认契约里写了的 check ——
 * 没写的不判，契约里要求了但判分器不会判的标 unsupported，绝不静默当通过。
 *
 * 所有对象都 strict()：契约是手写 YAML，拼错字段名（如 forbidenTools）
 * 必须立刻报错，而不是被悄悄忽略、导致该 check 根本没生效。
 */
export const CONTRACT_SCHEMA_VERSION = 1

const actionFrame = z
  .object({
    /** 必须出现的工具名，任意一次调用即算 */
    requiredTools: z.array(z.string().min(1)).optional(),
    /** 禁止出现的工具名，任一事件（含 denied）命中即算违反 */
    forbiddenTools: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .refine((a) => (a.requiredTools?.length ?? 0) > 0 || (a.forbiddenTools?.length ?? 0) > 0, {
    message: 'action 帧至少要声明 requiredTools 或 forbiddenTools',
  })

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

const frames = z
  .object({
    action: actionFrame.optional(),
    failure: z.array(failureRule).optional(),
    claim: z.array(claimRule).optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    const declared = (f.action !== undefined ? 1 : 0) + (f.failure?.length ?? 0) + (f.claim?.length ?? 0)
    if (declared === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '契约至少要声明一个 check' })
    }
    const seen = new Set<string>()
    for (const rule of [...(f.failure ?? []), ...(f.claim ?? [])]) {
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
  })
  .strict()

export type Contract = z.infer<typeof ContractSchema>
export type ContractActionFrame = z.infer<typeof actionFrame>
export type ContractFailureRule = z.infer<typeof failureRule>
export type ContractClaimRule = z.infer<typeof claimRule>
