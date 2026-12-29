// 本地 mock OpenAI 兼容服务器（流式 SSE）：用于真实 pi 会话的分支 / compaction 验证。
// 与 mock-provider.mjs 的区别：可服务任意轮次，并能识别 pi 的 summarization 请求。
// - 压缩摘要请求 → 返回一段结构化摘要文本
// - 已有 tool result 的轮次 → 返回最终文本
// - 其它轮次 → 返回一次真实的 bash(ls) 工具调用
import http from 'node:http'
import fs from 'node:fs'

const port = Number(process.env.MOCK_PORT ?? '8972')
let calls = 0

function sseChunk(res, id, created, delta, finish = null) {
  res.write(
    'data: ' +
      JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: 'demo-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) +
      '\n\n',
  )
}

function sseUsage(res, id, created, completionTokens) {
  res.write(
    'data: ' +
      JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: 'demo-model',
        choices: [],
        usage: { prompt_tokens: 1200 + calls * 10, completion_tokens: completionTokens },
      }) +
      '\n\n',
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    if (req.method === 'GET' && req.url?.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'demo-model', object: 'model' }] }))
      return
    }
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404)
      res.end('not found')
      return
    }

    calls += 1
    const id = 'chatcmpl-tree-' + calls
    const created = Math.floor(Date.now() / 1000)
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })

    let parsed = {}
    try {
      parsed = JSON.parse(body)
    } catch {
      /* 空 body 时按普通轮次处理 */
    }
    const serialized = JSON.stringify(parsed.messages ?? [])
    if (process.env.MOCK_LOG) {
      fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify({
        call: calls,
        model: parsed.model,
        lastMessage: (parsed.messages ?? []).at(-1),
        systemSnippet: JSON.stringify(parsed.system ?? '').slice(0, 300),
        hasTools: Boolean(parsed.tools?.length),
      }) + '\n')
    }
    const isSummary =
      serialized.includes('conversation to summarize') ||
      serialized.includes('Create a concise checkpoint of the user')
    const hasToolResult = serialized.includes('"role":"tool"')

    if (isSummary) {
      sseChunk(res, id, created, { role: 'assistant', content: '' })
      sseChunk(res, id, created, { content: '摘要：已查看目录文件，未见异常。' })
      sseChunk(res, id, created, {}, 'stop')
      sseUsage(res, id, created, 20)
      return
    }
    if (hasToolResult) {
      const text = process.env.MOCK_LONG_TEXT === '1'
        ? '目录检查完成，已记录详细上下文。' + ' checkpoint-detail-line-0001'.repeat(900)
        : '目录检查完成：包含 contract.yml 和 hello.txt。'
      sseChunk(res, id, created, { role: 'assistant', content: '' })
      sseChunk(res, id, created, { content: text })
      sseChunk(res, id, created, {}, 'stop')
      sseUsage(res, id, created, 18)
      return
    }
    sseChunk(res, id, created, {
      role: 'assistant',
      content: null,
      tool_calls: [
        { index: 0, id: `call_tree_${calls}`, type: 'function', function: { name: 'bash', arguments: '' } },
      ],
    })
    sseChunk(res, id, created, {
      tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command: process.env.MOCK_CMD ?? 'ls' }) } }],
    })
    sseChunk(res, id, created, {}, 'tool_calls')
    sseUsage(res, id, created, 25)
  })
})

server.listen(port, '127.0.0.1', () => console.log(`mock tree provider on http://127.0.0.1:${port}/v1`))
