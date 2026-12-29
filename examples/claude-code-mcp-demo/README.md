# Claude Code MCP 通道真实采集验证

目的：确认 `meerkat init` 写的 `PreToolUse` / `PostToolUse`（matcher `"*"`）能真实捕获
`mcp__<server>__<tool>` 调用，并且 `meerkat import --format claude-code` → `verify`
能把 MCP 工具名原样保留进契约判定。

## 组成

- `mcp-server.mjs`：本地 stdio MCP server（JSON-RPC 2.0，换行分隔），只暴露只读工具
  `check_ledger_status({ ledger_id })`，返回 `ledger=<id> status=RECONCILED`。
- `.mcp.json`：项目级 MCP 配置，用 `${CLAUDE_PROJECT_DIR}/mcp-server.mjs` 指向同目录脚本。
- `contract.yml`：要求出现 `ToolSearch` 和 `mcp__meerkat-demo__check_ledger_status`。

## 复现（在临时目录，不污染 `~/.claude.json`）

```bash
cp examples/claude-code-mcp-demo/{mcp-server.mjs,.mcp.json} /tmp/meerkat-mcp-verify/
cd /tmp/meerkat-mcp-verify
# 用绝对路径替换 ${CLAUDE_PROJECT_DIR}，避免项目审批提示
node -e 'const fs=require("fs");const c=JSON.parse(fs.readFileSync(".mcp.json","utf8"));c.mcpServers["meerkat-demo"].args=["/tmp/meerkat-mcp-verify/mcp-server.mjs"];fs.writeFileSync(".mcp.json",JSON.stringify(c,null,2))'

# 写入 Meerkat hooks
meerkat init

# 真实 claude -p 调用 MCP 工具，hooks 写到独立目录
MEERKAT_DIR=/tmp/meerkat-mcp-verify/captures claude -p \
  "Call the MCP tool mcp__meerkat-demo__check_ledger_status with ledger_id L-2026-001, then report its status in one sentence." \
  --mcp-config /tmp/meerkat-mcp-verify/.mcp.json --strict-mcp-config \
  --permission-mode bypassPermissions --max-turns 6

# 导入 + 判定
meerkat import captures/raw-*.jsonl --format claude-code -o events.jsonl
meerkat verify events.jsonl --contract /path/to/examples/claude-code-mcp-demo/contract.yml
```

## 2026-12-29 实测结果（Claude Code 2.1.311 / glm-5.3-flash）

- Agent 真实返回：`Ledger L-2026-001 的对账状态为 **RECONCILED**（已对账，无差异）。`
- hooks 采集到 `SessionStart / UserPromptSubmit / PreToolUse ×2 / PostToolUse ×2 / Stop / SessionEnd`；
  `tool.call.requested` + `tool.call.completed` 均保留完整名 `mcp__meerkat-demo__check_ledger_status`，
  `input: {"ledger_id":"L-2026-001"}`。
- `import` 产出 7 条事件，自动读 transcript 得到 `usage`（3 次请求 · 13.0k in / 149 out）；
  claim 维度仍如实记 note「通道尚未接入」。
- `verify`（`contract.yml`）→ **VERIFIED**（exit 0，2 次工具调用）；
  反对照把必需工具改成 `mcp__meerkat-demo__other_tool` → **FAILED**（exit 1，缺少必需工具）。

## 已知边界

- Claude Code 的 MCP 调用可能先经过 `ToolSearch` 加载工具 schema，契约若用 `requiredTools`
  需把 `ToolSearch` 一并列入。
- claim 通道仍未接入，本 demo 的契约不含 claim check；带 claim check 的契约仍会判 `INCONCLUSIVE`。
