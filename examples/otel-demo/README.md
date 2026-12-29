# OTel demo：OpenTelemetry GenAI span → Meerkat 事件流（R7）

真实用 OpenTelemetry JS SDK（`@opentelemetry/sdk-trace-base` + `@opentelemetry/resources`）
+ `@opentelemetry/otlp-transformer` 的 `JsonTraceSerializer` 生成 OTLP JSON
（**不是手写 JSON**），再用 `meerkat import --format otel` 导入并 verify。

`otel-traces.json` 含 3 个 trace（每个 trace 一个 execution，`exec_otel_<traceId>`）：

| 文件 | traceId | 场景 | 导入后事件 |
|---|---|---|---|
| `events/complete.jsonl` | `db54476f19471fbc065195887b7422c8` | agent 正常结束；Read×2 / Edit×2 / Write×1；chat span 带 GenAI usage | 13 条（含 5 组 tool request/complete、usage 聚合到终态） |
| `events/no-tools.jsonl` | `032239f7d6d9582d04cae1a212636780` | 纯 chat，没有任何 tool span | 3 条（created/task/terminal） |
| `events/failed.jsonl` | `5d8dc1eef7c49553c22984d0b88cd11a` | 根 span status=ERROR，含一个 Bash 调用 | 5 条，终态 `execution.failed` |

## 复现

```bash
pnpm build
CLI="node packages/cli/dist/index.js"

# OTLP JSON 直接导入（多 trace 时用 --trace 选一个）
$CLI import examples/otel-demo/otel-traces.json --format otel \
  --trace db54476f19471fbc065195887b7422c8 -o /tmp/otel-complete.jsonl

# 正例：action + cost 契约 → VERIFIED
$CLI verify examples/otel-demo/events/complete.jsonl \
  --contract examples/otel-demo/contracts/action.yml

# 没有 tool span 的 trace：manifest 声明 toolCalls 不可观测 → action 类 unsupported → INCONCLUSIVE
$CLI verify examples/otel-demo/events/no-tools.jsonl \
  --contract examples/otel-demo/contracts/action.yml

# 失败执行：forbidden Bash + 缺 Read/Edit → FAILED
$CLI verify examples/otel-demo/events/failed.jsonl \
  --contract examples/otel-demo/contracts/action.yml

# 声明了 claim 的契约：OTel 没有 claim 语义 → claim 项 INCONCLUSIVE（不当作通过）
$CLI verify examples/otel-demo/events/complete.jsonl \
  --contract examples/otel-demo/contracts/claim.yml
```

## 映射与诚实声明

- `gen_ai.operation.name=execute_tool` 或带 `gen_ai.tool.name` 的 span → 一对
  `tool.call.requested` + `tool.call.completed/failed`；`gen_ai.tool.call.arguments` / `.result`
  是 JSON 字符串时解开为对象；span status=ERROR → `tool.call.failed`。
- 带 `gen_ai.usage.input_tokens` / `output_tokens` 的 span（chat / invoke_agent）按模型聚合
  `usage`，挂到终态事件；根 span 结束时间缺失时不伪造终态（只加 note）。
- 根 span 的 `meerkat.prompt` / `gen_ai.prompt` 或 `gen_ai.user.message` 事件 → `task.input`。
- `manifest.observable`：`claims=false`（OTel GenAI 无 claim/evidence 语义）；
  trace 里没有 tool span 时 `toolCalls / toolResults=false` —— verify 对 action 帧的 check
  判 `unsupported`，避免把「没采集到工具调用」误判成「没有调用必需工具」或
  「没有用禁用工具」。
- 兼容 OTLP JSON（`resourceSpans/scopeSpans`，旧名 `instrumentationLibrarySpans`）、
  裸 span 数组、单 span、JSONL，以及 snake_case 字段；`--trace` 过滤；隐私与
  `--redact` / `--retain-raw` 复用 `import` 公共逻辑。

## 2026-12-29 实测输出

```
$ meerkat verify events/complete.jsonl --contract contracts/action.yml
执行状态 COMPLETED          验证状态 VERIFIED
耗时 9.0s · 5 次工具调用 · 3 次请求 · 5.0k in / 530 out
✓ action  required-tools   Read ×2 · Edit ×2
✓ action  forbidden-tools  未出现禁用工具 Bash
✓ cost    cost-budget      预算内：请求数 3、输入 tokens 4950

$ meerkat verify events/no-tools.jsonl --contract contracts/action.yml
执行状态 COMPLETED          验证状态 INCONCLUSIVE
⊘ action  required-tools   adapter（otel-genai）声明工具调用不可观测，action 类判定无法进行
⊘ action  forbidden-tools  adapter（otel-genai）声明工具调用不可观测，action 类判定无法进行
✓ cost    cost-budget      预算内：请求数 1、输入 tokens 300

$ meerkat verify events/failed.jsonl --contract contracts/action.yml
执行状态 FAILED             验证状态 FAILED
✗ action  required-tools   缺少必需工具：Read、Edit
✗ action  forbidden-tools  越权使用禁用工具 Bash（seq 3, 4）
✓ cost    cost-budget      预算内：请求数 1、输入 tokens 900

$ meerkat verify events/complete.jsonl --contract contracts/claim.yml
执行状态 COMPLETED          验证状态 INCONCLUSIVE
✓ action  required-tools / forbidden-tools
? claim   root-cause-supported  事件流中没有 claim（claims: unavailable）
```

退出码：VERIFIED 0；INCONCLUSIVE / FAILED 1。
