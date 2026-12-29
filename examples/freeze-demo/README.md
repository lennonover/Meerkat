# freeze demo：从一次成功执行反推契约草稿（R7）

回答「这次执行做对了，能不能把它固化成契约？」——能，但必须防「事后移动球门」：
契约应该事前写，从成功执行反推天然带利益冲突，所以产物只能是**草稿**。

## 数据来源（真实录像）

源执行：`examples/compare-demo/traces/pi-claim.jsonl`（真实 pi 会话，GLM-5.3-flash，
定位订单 10086 总价错因并调用 `report_claim` 挂证据，终态 completed）。

```bash
pnpm build
node packages/cli/dist/index.js freeze examples/compare-demo/traces/pi-claim.jsonl \
  --task "排查订单 10086 总价算错" --out /tmp/contract-draft.yml

# 人工审阅草稿后确认（不覆盖已有文件；确认后来源执行仍被拒绝）
node packages/cli/dist/index.js freeze confirm /tmp/contract-draft.yml --out /tmp/contract.yml
```

仓库里的 `contract-draft.yml` / `contract.yml` 就是上述命令的实际产物。

## 反推结果

- `action.requiredTools: [Bash, Edit, Read]`：实际调用过的工具。**不反推** `forbiddenTools`
  和 `guards`——成功执行里没调用某工具不代表被禁止，被拒的调用本身会被
  `forbidden-tools` 判违规，反推会导致自检失败；这两类需要人工补（命令输出里列在
  「未反推」）。
- `failure`: 源执行有 `tool.call.failed`，冻结 `retry-without-inspection`。
- `claim`: 按源 claim 的 `type` 分组，取组内证据类型交集 → `claim-root_cause`
  要求 `[command_output, error_log, source_code]`。
- `cost`: 按观测值 × 1.5 上界估算（`--headroom` 可调）。

## 防滥用约束（退出码 2，全部 fail closed）

| 约束 | 验证 |
|---|---|
| 产出必须标 draft | 文件头 `# meerkat:contract-status draft`；未确认前 verify/audit/signals/compare/report/semantic 一律拒绝 |
| 必须人工确认才生效 | `freeze confirm <draft.yml> --out <contract.yml>` 把状态翻成 confirmed（元数据保留） |
| 不得用于产生它的那次执行 | 契约记录 `freeze-source-execution`；verify/compare 等遇到同 execution_id 直接拒绝 |
| 不得覆盖已有契约 | `--out` 目标已存在即拒绝（草稿与确认两步都检查） |

## 2026-12-29 实测

- freeze 输出 draft：requiredTools 3 个 + claim 1 条 + cost 4 项上限；skipped 列出
  guards / forbiddenTools 需人工补；自检通过
- draft 直接 verify：退出码 2，提示先 `freeze confirm`
- confirm → 再次确认同一 `--out`：退出码 2（不得覆盖）
- 用确认后的契约 verify 来源执行：退出码 2（防滥用：不得用于来源执行）
- 另一份真实轨迹（`examples/compare-demo/traces/pi-baseline.jsonl`，无 claim）冻结时
  只产出 action / failure / cost，claim 规则不生成并在「未反推」里说明，说明反推严格
  跟随源证据而不是模板
