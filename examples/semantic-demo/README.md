# semantic demo：语义类 check 与 kappa 单独审计（R7）

确定性 check（verify）只用纯函数判分；「根因说得对不对、证据是否真的支撑结论」
这类语义质量单独评估：模型按 0–5 分档给分，再与人工标注逐条对齐算 Cohen's kappa
（同时报二次加权 kappa），**永远不进 verify 的确定性指标，也不换算成通过率**。

## 文件

| 文件 | 作用 |
|---|---|
| `contract.yml` | 契约只声明 `frames.semantic`（`root-cause-quality`，`claimType: root_cause`） |
| `cases/*.jsonl` | 5 条带 `root_cause` claim 的轨迹：4 条来自 `examples/audit-demo`（同一 bug 的手写 fixture），1 条是 `examples/compare-demo/traces/pi-claim.jsonl`（真实 pi 会话） |
| `runs.jsonl` | case 清单（id → path） |
| `predictions.jsonl` | 真实 GLM-5.3-flash 按 rubric 打出的 0–5 分（离线复算用） |
| `labels.jsonl` | 人工标注分数 + 依据（gold） |

## 复现

```bash
pnpm build
CLI="node packages/cli/dist/index.js"

# 离线复算 kappa（不调用 LLM）
$CLI semantic --contract examples/semantic-demo/contract.yml \
  --runs examples/semantic-demo/runs.jsonl \
  --predictions examples/semantic-demo/predictions.jsonl \
  --labels examples/semantic-demo/labels.jsonl

# 在线打分（需要 LLM 配置；兼容 ANTHROPIC_* 三件套）
#   MEERKAT_LLM_BASE_URL / MEERKAT_LLM_TOKEN / MEERKAT_LLM_MODEL
$CLI semantic --contract examples/semantic-demo/contract.yml \
  --runs examples/semantic-demo/runs.jsonl \
  --labels examples/semantic-demo/labels.jsonl \
  --out /tmp/predictions.jsonl
```

输出（2026-12-29 实测，GLM-5.3-flash）：

```
语义类 check 审计（0–5 分档；单独报告，不进 verify 确定性判定）
  root-cause-quality: n=5 · 完全一致 60.0% · kappa=0.500（中等一致）· 二次加权 kappa=0.800 · 平均偏差 0.60
    ⚠ kappa 低 / 不可判定：n=5 < 10：kappa 估计不稳定，只作参考，不能当准确率；kappa < 0.6：语义 check 一致性低，单独标记，不可信且不得混入确定性指标
边界：语义类 check 的 kappa 只在人工标注的 gold 集上测得，样本少时区间很宽；它永远不参与 verify 的确定性判定，也不能换算成通过率
```

模型分 vs 人工标（`predictions.jsonl` 这一轮）：

| case | 模型 | 人工 | 说明 |
|---|---|---|---|
| pos-baseline | 4 | 4 | 一致；模型仍保留「缺原始值佐证」的扣分理由 |
| pos-variant | 2 | 4 | 模型更严：认为断言期望值推不出「应向下取整」 |
| neg-claim | 2 | 1 | 模型认可取整方向假设；人工因编造行号给 1 |
| neg-guard | 1 | 1 | 一致：只有断言日志就猜根因 |
| pi-claim | 5 | 5 | 一致：真实 pi 会话，证据链完整 |

同一命令再跑一次（同 prompt）模型分为 2/3/2/1/5，kappa=0.318、二次加权 0.750、
平均偏差 0.80 —— **分数会随采样波动**，所以语义 check 只能靠 kappa 审计 + 多次重复
看稳定性，单次分数不能当判定用。另外一次 5 条里 3 条模型没有按两行格式输出，
`meerkat semantic` 已加「解析失败重试一次 + 报错带原文片段」（见 `packages/cli/src/index.ts`）。

## 结论与边界

- **这是真实结果，不是演示期望值**：kappa 0.500 低于 0.6，命令如实标 low 并附小样本
  提示 —— 语义 check 的模型打分与人工口径仍有明显偏差（对正向样例偏严；二次加权
  kappa 0.800 说明大方向接近、档位有偏移），不能当准确率用。
- 语义评分只经 `meerkat semantic` 调用 LLM；`verify` 是纯函数，永不调用 LLM，也不读
  这些分数。契约同时声明确定性帧与语义帧时，verify 只对语义规则输出一行 note，
  判定仍只看确定性 check；**只含语义规则的契约 verify 判 INCONCLUSIVE**（无法用
  确定性方法判定）。
- 人工标注由仓库作者按 rubric 给出。**本次是单人非盲标（看过模型分后再定标），
  存在锚定风险**；正式评测应双盲、多人标注并报一致性区间。
- n=5 很小，kappa 区间很宽（命令已输出 n<10 警告）；这 5 条里 4 条是手写 fixture，
  只有 1 条真实轨迹，不能外推到真实分布。
