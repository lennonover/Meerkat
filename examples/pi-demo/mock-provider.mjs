// 本地 mock OpenAI 兼容服务器（流式 SSE）：给 pi 提供模型响应，让真实会话跑通。
// 脚本化两轮：第 1 轮返回 bash ls 的 tool_call；第 2 轮返回最终文本。
import http from 'node:http'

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

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    if (req.method === 'GET' && req.url?.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'demo-model', object: 'model' }] }))
      return
    }
    if (req.method === 'POST' && req.url?.includes('/chat/completions')) {
      calls += 1
      const id = 'chatcmpl-' + calls
      const created = Math.floor(Date.now() / 1000)
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      if (calls === 1) {
        sseChunk(res, id, created, { role: 'assistant', content: null, tool_calls: [
          { index: 0, id: 'call_mock_1', type: 'function', function: { name: 'bash', arguments: '' } },
        ] })
        sseChunk(res, id, created, { tool_calls: [
          { index: 0, function: { arguments: JSON.stringify({ command: 'ls' }) } },
        ] })
        sseChunk(res, id, created, {}, 'tool_calls')
      } else {
        sseChunk(res, id, created, { role: 'assistant', content: '' })
        sseChunk(res, id, created, { content: '目录里共有 2 个文件：contract.yml 和 hello.txt。' })
        sseChunk(res, id, created, {}, 'stop')
      }
      // OpenAI 流式协议：最后一个 chunk 携带 usage
      res.write(
        'data: ' +
          JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model: 'demo-model',
            choices: [],
            usage: {
              prompt_tokens: 1200 + calls * 10,
              completion_tokens: calls === 1 ? 25 : 18,
            },
          }) +
          '\n\n',
      )
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
})

server.listen(8971, '127.0.0.1', () => console.log('mock provider on http://127.0.0.1:8971/v1'))
