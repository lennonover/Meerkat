# compare demo：两组配对对比（R6）

回答「换了一版 Agent / 改了判分器之后，结论还站得住吗」。不是比两个百分数，而是同时给出
**配对显著性、保序性 / 区分度 / 反转、失败聚类、判分器误差敏感性**。

## 数据来源（真实录像，非合成事件）

`build.mjs` 调用 `meerkat import` 把仓库内三份**真实 harness 录像**转成事件流：

| 事件流 | 原始录像 | 来源 |
|---|---|---|
| `traces/pi-claim.jsonl` | `packages/formats/fixtures/pi-session-claim.jsonl` | 真实 pi 会话（GLM-5.3-flash + `report_claim`） |
| `traces/pi-baseline.jsonl` | `packages/formats/fixtures/pi-session-baseline.jsonl` | 真实 pi 会话（裸 baseline） |
| `traces/cc-glm.jsonl` | `packages/formats/fixtures/claude-code-glm-hooks.jsonl` + transcript | 真实 Claude Code 会话（GLM-5.3-flash） |

基于这三份真实事件流构造 18 个配对 case（`subject` 为 `pi` / `claude-code`）：

- **A 组**：真实录像原样，18/18 通过。
- **B 组**：在真实录像上确定性注入 11 处 `Write` 调用（与 R5.5 变异同源思路，
  不改 usage / 时间戳 / 终态），模拟「新版 Agent 开始擅自写文件」的回归；仅对 `pi` 主体注入，
  使两个主体的名次关系发生改变。

## 复现

```bash
pnpm build
node examples/compare-demo/build.mjs

# 不带判分器误差的纯配对对比
meerkat compare --a examples/compare-demo/runs-a.jsonl \
  --b examples/compare-demo/runs-b.jsonl \
  --contract examples/compare-demo/contract.yml

# 带 audit 误差上界（敏感性分析，禁止外推）
meerkat audit --contract examples/audit-demo/contract.yml \
  --cases examples/audit-demo/gold.jsonl --json > /tmp/audit.json
meerkat compare --a examples/compare-demo/runs-a.jsonl \
  --b examples/compare-demo/runs-b.jsonl \
  --contract examples/compare-demo/contract.yml --audit /tmp/audit.json
```

清单每行格式：`{"id":"case-01","path":"cases-a/case-01.jsonl","subject":"pi"}`，`path` 相对清单目录；
同一 `id` 出现多次即为重复运行，用于 `pass^k`（需要每个 case 都跑同样的 k 次）。

## 2026-12-29 实测输出

```
配对对比 A → B · 有效 18 个 case
通过率 A 100.0% [82.4%, 100.0%] → B 38.9% [20.3%, 61.4%]  (-61.1pp)
配对：都过 7 · 都败 0 · 仅 A 过 11（B 回归） · 仅 B 过 0（B 改进）
McNemar 精确检验 p=0.00098 → 显著
最小可检出差异 43.6pp（样本量满足） · 配对差区间 [-100.0pp, -48.2pp]

保序性 / 区分度（按 subject）：名次保持
  A: claude-code 100.0% / pi 100.0%
  B: claude-code 100.0% / pi 8.3%
  领先分差 0.0pp → 91.7pp（91.7pp）· margin-distorted

判分器误差敏感性：gold 上界 65.8% 大于观测差异 → margin-distorted
  注：gold 集误差率只用于敏感性分析，禁止外推到真实分数（PLAN §11.5 三）

失败聚类：
  A: 无
  B: forbidden-tools ×11
token 用量配对差 bootstrap 区间：[0, 0]

结论：significant-regression · 标记风险
```

退出码 1（显著回归 / 分差失真）。`--json` 输出完整结构化报告，包含逐 case 的 `aVerdict` / `bVerdict`。

## 统计口径（PLAN §10 C / §11 / §11.5 四）

| 情况 | 处理 |
|---|---|
| 样本量 < 10 | 不做检验，直接报「不可判定」 |
| 全通过 / 全失败（McNemar 分母为 0） | 零方差特判，不算 p 值 |
| 配对二值显著性 | McNemar 双侧精确检验 + Newcombe 配对差区间 |
| 差异是否可信 | 必报最小可检出差异；观测差异低于它则「不可判定」 |
| 同一 case 跑 k 次 | `pass^k`（全过才算可靠）+ 方差 |
| 配对连续数据（token / 耗时） | 固定种子配对 bootstrap 区间 |
| 判分器误差 > 观测差异 | 按保序性 / 区分度 / 反转三档处理；gold 集误差率禁止外推 |
