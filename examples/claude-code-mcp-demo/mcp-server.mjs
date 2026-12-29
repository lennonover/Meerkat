// 本地 stdio MCP server：用于真实 Claude Code 会话验证 MCP 工具通道采集。
// 协议：MCP JSON-RPC 2.0 over stdio（换行分隔），只暴露一个只读工具。
import readline from 'node:readline'

const TOOL = {
  name: 'check_ledger_status',
  description: 'Return the reconciliation status of a ledger id (demo fixture).',
  inputSchema: {
    type: 'object',
    properties: { ledger_id: { type: 'string', description: 'Ledger identifier' } },
    required: ['ledger_id'],
  },
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  if (!line.trim()) return
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  if (req.method === 'initialize') {
    reply(req.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'meerkat-mcp-demo', version: '1.0.0' },
    })
    return
  }
  if (req.method === 'tools/list') {
    reply(req.id, { tools: [TOOL] })
    return
  }
  if (req.method === 'tools/call' && req.params?.name === TOOL.name) {
    const ledgerId = req.params?.arguments?.ledger_id ?? 'unknown'
    reply(req.id, {
      content: [{ type: 'text', text: `ledger=${ledgerId} status=RECONCILED` }],
      isError: false,
    })
    return
  }
  if (req.id !== undefined) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: 'Method not found' },
      }) + '\n',
    )
  }
})
