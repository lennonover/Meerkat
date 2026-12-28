# pi 真实会话 demo（无需 provider 凭证）

用本地 mock OpenAI 兼容服务器充当模型，让 pi **真实**跑一轮 agent 会话：
真实的工具执行（bash）、真实的 session v3 文件落盘、真实的 usage 记录——
只有模型响应是脚本化的。用来验证 Meerkat 的 pi 适配器吃真实录像。

## 步骤

```bash
# 1. 启动 mock provider（监听 127.0.0.1:8971）
node examples/pi-demo/mock-provider.mjs &

# 2. 在任意工作目录真实运行 pi（agent-dir / session-dir 用临时目录，不污染 ~/.pi）
mkdir -p /tmp/pi-agent /tmp/pi-sessions
cp examples/pi-demo/models.json /tmp/pi-agent/models.json
pi -p "用 bash 运行 ls 看看目录里有什么文件" \
   --provider mockdemo --model demo-model \
   --agent-dir /tmp/pi-agent --session-dir /tmp/pi-sessions

# 3. 导入真实 session 并验证
meerkat import /tmp/pi-sessions/<最新>.jsonl --format pi -o events.jsonl
meerkat verify events.jsonl --contract examples/pi-demo/contract.yml
# → VERIFIED

# 4. cost 预算判定（故意超限，应判 FAILED，退出码 1）
meerkat verify events.jsonl --contract examples/pi-demo/contract-budget.yml
```

## 说明

- mock 两轮脚本化：第 1 轮返回 `bash ls` 的 tool_call，第 2 轮返回文本；
  最后一个 SSE chunk 按 OpenAI 协议携带 usage（pi 会真实解析并写进 session）。
- 在 WorkBuddy 沙箱里跑 pi 需绕过其 fs shim：`env -u NODE_OPTIONS -u NODE_PATH pi ...`。
- 2026-12-28 实测：import 产出 5 条事件（含 usage 2.4k in / 43 out），
  verify VERIFIED；超预算契约判 FAILED（2 请求 > 1，2430 tokens > 500）。

## 用真实模型（可选）

把 `/tmp/pi-agent/models.json` 换成真实 provider（例：Anthropic 兼容端点，
apiKey 用环境变量插值，token 不落盘）：

```json
{
  "providers": {
    "anthropic": {
      "baseUrl": "https://open.bigmodel.cn/api/anthropic",
      "apiKey": "$ANTHROPIC_AUTH_TOKEN",
      "models": [{ "id": "glm-5.3-flash", "contextWindow": 128000, "maxTokens": 8192 }]
    }
  }
}
```

```bash
ANTHROPIC_AUTH_TOKEN=<your-token> pi -p "..." --provider anthropic --model glm-5.3-flash \
  --agent-dir /tmp/pi-agent --session-dir /tmp/pi-sessions
```

实测（2026-12-28，GLM-5.3-flash）：真实 LLM 决策（自行选择 `ls -la`）+ 真实工具执行
+ 真实 usage（6.6k in / 153 out），import → verify VERIFIED。
