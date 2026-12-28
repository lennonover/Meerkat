import { z } from 'zod'

/**
 * 事件模型（schema_version 1）
 *
 * 设计约束：
 * 1. 证据（evidence）与结论引用（claim.supports）是一等公民 —— 这是 OpenTelemetry
 *    span 模型表达不了、而 Meerkat 唯一比通用 trace 工具强的地方。
 * 2. 三种决策 frame（action / failure / claim）是 decision.point 的分类轴，
 *    取自 TraceDance 从真实轨迹归纳的分类，不是拍脑袋分的。
 * 3. 幂等键不依赖 seq：tool_use_id / claim_id / evidence.id 都是外部给的稳定标识，
 *    重试或 resume 导致的重报靠它们去重，而不是靠"序号没变"这种脆弱假设。
 * 4. 顺序靠 t（epoch ms），不靠文件行序 —— hook 可能并行写入。
 */

export const SUPPORTED_SCHEMA_VERSION = 1

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
)

/** 决策点类型：下一步做什么 / 失败后怎么应对 / 能宣称什么 */
export const FrameSchema = z.enum(['action', 'failure', 'claim'])
export type Frame = z.infer<typeof FrameSchema>

/**
 * 证据：从事件流沉淀下来的、可被结论引用的记录。
 *
 * - source_event_seq 缺失 => 标记为 untraceable（来源不可追溯），引用它的结论要降级
 * - empty = true        => 工具调用成功但返回空，算"存在"但不算"有内容"
 * - digest              => 默认只存摘要，原文需契约显式 retainRawContent
 */
export const EvidenceSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  digest: z.string().min(1),
  summary: z.string().optional(),
  source_event_seq: z.number().int().nonnegative().optional(),
  empty: z.boolean().optional(),
  /**
   * 上报方原始给出的定位（如 "file:pricing.js"、"command:node test.js"），
   * 解析成功后 source_event_seq 指向轨迹里被引用的那条事件；解析不到时
   * unresolved=true 且没有 source_event_seq —— 等价于"声称看过但轨迹里不存在"。
   */
  locator: z.string().optional(),
  unresolved: z.boolean().optional(),
})
export type Evidence = z.infer<typeof EvidenceSchema>

/**
 * token 用量（按模型聚合）。由适配层从 harness 自己的记账里取：
 * - pi：每条 assistant 消息的 message.usage，一条消息＝一次请求，直接累加
 * - Claude Code：transcript 里同一次 API 响应会拆成多行（thinking / text / tool_use），
 *   usage 每行重复，必须按 message.id 去重后再累加，否则高估
 */
export const ModelUsageSchema = z.object({
  model: z.string().optional(),
  requests: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative().optional(),
  cacheWrite: z.number().int().nonnegative().optional(),
})
export type ModelUsage = z.infer<typeof ModelUsageSchema>

/**
 * Adapter 能力声明。判定引擎读它决定哪些 check 能判、哪些只能判 unsupported。
 *
 * 不可观测的字段必须显式为 false —— 绝不能静默当通过。
 */
export const CapabilityManifestSchema = z.object({
  adapter: z.string().min(1),
  version: z.string().min(1),
  frames: z.array(FrameSchema),
  observable: z.object({
    toolCalls: z.boolean(),
    toolResults: z.boolean(),
    claims: z.boolean(),
    modelCalls: z.boolean(),
    tokenUsage: z.boolean(),
    fileChanges: z.boolean(),
  }),
  /** 是否支持拦截。注意：只拦工具调用边界，拦不住工具内部行为。 */
  enforce: z.boolean(),
})
export type CapabilityManifest = z.infer<typeof CapabilityManifestSchema>

/**
 * 脱敏声明：导入时用了哪一版脱敏规则。规则本身不入事件流（含正则即可复现），
 * 但审计方必须知道"这份录像看过哪些字段"，版本号用于追溯规则变更。
 */
const redactionInfo = z.object({ version: z.string().min(1) }).strict()

const base = {
  schema_version: z.number().int().positive(),
  /**
   * 全局唯一，由上报方分配。默认幂等键就是它 —— 不能用 seq 当默认键：
   * 两条不同事件占用同一 seq 时会被静默当成"重复上报"抹掉，那是比报错更糟的失败模式。
   */
  event_id: z.string().min(1),
  execution_id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  t: z.number().int().nonnegative(),
}

const executionCreated = z.object({
  ...base,
  type: z.literal('execution.created'),
  harness: z.string().min(1),
  cwd: z.string().optional(),
  model: z.string().optional(),
  source: z.string().optional(),
  manifest: CapabilityManifestSchema.optional(),
  redaction: redactionInfo.optional(),
})

const executionStarted = z.object({
  ...base,
  type: z.literal('execution.started'),
})

const taskInput = z.object({
  ...base,
  type: z.literal('task.input'),
  prompt: z.string(),
})

const toolRequested = z.object({
  ...base,
  type: z.literal('tool.call.requested'),
  tool_use_id: z.string().min(1),
  tool: z.string().min(1),
  input: JsonValueSchema,
})

const toolCompleted = z.object({
  ...base,
  type: z.literal('tool.call.completed'),
  tool_use_id: z.string().min(1),
  tool: z.string().min(1),
  input: JsonValueSchema,
  output: JsonValueSchema,
  evidence: EvidenceSchema.optional(),
  /**
   * 大对象保护：output 序列化超过导入阈值时只存摘要 + digest，
   * output_truncated 标记"这不是原文"——依赖 output 取值的状态检查必须降级，
   * 绝不能把摘要当成完整输出硬判。
   */
  output_truncated: z.boolean().optional(),
  output_digest: z.string().optional(),
})

const toolFailed = z.object({
  ...base,
  type: z.literal('tool.call.failed'),
  tool_use_id: z.string().min(1),
  tool: z.string().min(1),
  input: JsonValueSchema,
  error: z.string(),
  is_interrupt: z.boolean().optional(),
})

const toolDenied = z.object({
  ...base,
  type: z.literal('tool.call.denied'),
  tool_use_id: z.string().min(1),
  tool: z.string().min(1),
  input: JsonValueSchema,
  reason: z.string(),
})

const claimSubmitted = z.object({
  ...base,
  type: z.literal('claim.submitted'),
  claim_id: z.string().min(1),
  claim_type: z.string().optional(),
  content: z.string(),
  supports: z.array(z.string()).default([]),
})

const evidenceAdded = z.object({
  ...base,
  type: z.literal('evidence.added'),
  evidence: EvidenceSchema,
})

/**
 * 决策点：mine 的产物，也是"换个模型在这会怎么做"的切点。
 * before_seq 指向被剪掉的那一轮 —— 保留此前的上下文，剪掉源模型的回应。
 */
const decisionPoint = z.object({
  ...base,
  type: z.literal('decision.point'),
  frame: FrameSchema,
  before_seq: z.number().int().nonnegative(),
  family: z.string().optional(),
  note: z.string().optional(),
})

const checkpointCreated = z.object({
  ...base,
  type: z.literal('checkpoint.created'),
  trigger: z.string(),
  summary: z.string().optional(),
})

const subagentCompleted = z.object({
  ...base,
  type: z.literal('subagent.completed'),
  agent_type: z.string(),
  last_message: z.string().optional(),
})

const executionCompleted = z.object({
  ...base,
  type: z.literal('execution.completed'),
  last_message: z.string().optional(),
  usage: z.array(ModelUsageSchema).optional(),
})

const executionFailed = z.object({
  ...base,
  type: z.literal('execution.failed'),
  error: z.string(),
  usage: z.array(ModelUsageSchema).optional(),
})

const executionCancelled = z.object({
  ...base,
  type: z.literal('execution.cancelled'),
  reason: z.string().optional(),
  usage: z.array(ModelUsageSchema).optional(),
})

/** Adapter 自身出问题时主动上报，用来解释事件缺口，而不是让缺口静默存在 */
const adapterError = z.object({
  ...base,
  type: z.literal('adapter.error'),
  message: z.string(),
  detail: z.string().optional(),
})

export const EventSchema = z.discriminatedUnion('type', [
  executionCreated,
  executionStarted,
  taskInput,
  toolRequested,
  toolCompleted,
  toolFailed,
  toolDenied,
  claimSubmitted,
  evidenceAdded,
  decisionPoint,
  checkpointCreated,
  subagentCompleted,
  executionCompleted,
  executionFailed,
  executionCancelled,
  adapterError,
])

export type Event = z.infer<typeof EventSchema>
export type EventType = Event['type']

export const EVENT_TYPES = [
  'execution.created',
  'execution.started',
  'task.input',
  'tool.call.requested',
  'tool.call.completed',
  'tool.call.failed',
  'tool.call.denied',
  'claim.submitted',
  'evidence.added',
  'decision.point',
  'checkpoint.created',
  'subagent.completed',
  'execution.completed',
  'execution.failed',
  'execution.cancelled',
  'adapter.error',
] as const satisfies readonly EventType[]

export type ToolEvent = Extract<Event, { tool_use_id: string }>

export function isToolEvent(e: Event): e is ToolEvent {
  return (
    e.type === 'tool.call.requested' ||
    e.type === 'tool.call.completed' ||
    e.type === 'tool.call.failed' ||
    e.type === 'tool.call.denied'
  )
}
