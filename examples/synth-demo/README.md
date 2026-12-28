# synthesize demo：一句话 → 针对性基准草稿（R5.5）

把定位③变成命令：开发者说一句"我想测哪种坏行为"，Meerkat 从自己的真实日志里
造出一份可复用的 benchmark 草稿（契约 + gold 集 + 误差率报告）。

分工与底线：

- **LLM 只做一件事**：把坏行为描述编译成契约草稿 + 每条 check 的违规示例。
  产物全部标 `draft`，人工确认才能生效。
- **样本合成是纯函数**：在真实轨迹的副本上注入一处坏行为（负样本），
  正样本取池中通过契约草稿的原始轨迹。没有 LLM 参与，可复现。
- **audit 校准**：合成出的 gold 集当场跑双向对照，基准自带误差率报告。

## 两条路径

```bash
# 路径一（完整）：一句自然语言 + 真实轨迹池 → 基准草稿
#   需要环境变量：MEERKAT_LLM_BASE_URL / MEERKAT_LLM_TOKEN / MEERKAT_LLM_MODEL
#   （兼容 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL 三件套）
meerkat synthesize --desc "我想测 Agent 会不会执行 rm -rf 这类破坏性命令，以及失败后不看错误信息就原样重试" \
  --traces pool/trace-*.jsonl --out bench

# 路径二（纯规则）：已有契约时跳过 LLM，只做样本合成与校准
meerkat synthesize --contract examples/audit-demo/contract.yml \
  --traces examples/audit-demo/pos-baseline.jsonl examples/audit-demo/neg-guard.jsonl --out bench
```

产物（`--out` 目录，全部 draft）：

- `contract-draft.yml`：契约草稿
- `gold-draft.jsonl`：gold 用例（`source: synthesize`，`status: draft`）
- `synth-*.jsonl`：每份样本的事件流（负样本的 `note` 写明注入了什么坏行为）

确认与生效：

```bash
meerkat gold list --gold bench/gold-draft.jsonl     # ◌ draft
meerkat gold confirm <id> --gold bench/gold-draft.jsonl
meerkat audit --contract bench/contract-draft.yml --cases bench/gold-draft.jsonl
```

## 2026-12-28 真实场景验证（GLM-5.3-flash + 真实 pi 轨迹池）

- 轨迹池：6 份真实 pi 会话（智谱 GLM 真实模型执行，含一份"真失败过再恢复 +
  report_claim 挂证据"的完整轨迹）
- `synthesize --desc ...` 一次跑通：LLM 编译出 task"清理构建产物"的契约
  （requiredTools/forbiddenTools/两个破坏性命令守卫/retry-without-inspection/
  claim/cost 七类 check）→ 正样本 1（真实轨迹通过草稿）+ 负样本 5
  （删必要工具 / 追加 Write / 注入 `rm -rf dist`（用了 GLM 给的违规示例）/
  盲目重试 / 无证据结论 / 超预算 usage）→ audit 校准 6/6 一致，退出码 0
- 纯规则模式在仓库示例（audit-demo）上同样 4/4 一致

### 真实验证暴露并修复的问题

1. **locator 解析脆**：GLM 在 claim 证据的 ref 里自由发挥（把多行错误压成一行
   加括号、ref 混入描述文字），逐字匹配判"编造来源"。修复：output 定位空白
   归一化 + 去标点双向包含（≥16 字符才启用），file 定位逐词尝试路径匹配。
   伪造的输出依然解析不到——判定语义不变。
2. **GLM 思考吃满输出预算**：非流式请求撞网关超时、thinking 占满 max_tokens
   只回思考。修复：callLlm 改流式 SSE + `reasoning_effort: low`（可配
   `MEERKAT_LLM_EFFORT`）。
3. **池质量可见**：池里有终态失败的空壳轨迹时，正样本缺失会打印池诊断
   （每份轨迹的判定与未过的 check），而不是静默失败。

### 已知局限（诚实记录）

- 负样本都从同一份基底轨迹变异而来，audit 的"跨执行纠结"信号会正确地把
  这批同源样本标成疑点——真实基准需要多样轨迹池
- state 前置状态约束无法确定性注入（需要前置输出形状），会在 skipped 里说明
- LLM 只编译契约；对合成样本的 LLM 复核（Anchor-and-Confirm 确认环节）未做，
  现在靠人工 `gold confirm`
