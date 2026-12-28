/**
 * 极简 LLM 客户端（Anthropic 兼容 /v1/messages），只服务"造评测"侧
 * （synthesize 的契约草稿编译）。打分侧永不调用 LLM。
 *
 * 配置来源（环境变量，token 不落盘）：
 *   MEERKAT_LLM_BASE_URL / MEERKAT_LLM_TOKEN / MEERKAT_LLM_MODEL
 * 兼容 Claude Code 的既有变量名：
 *   ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL
 */
export interface LlmConfig {
  baseUrl: string
  token: string
  model: string
  /** 思考力度（GLM 系模型始终思考，low 档给正文留足空间）；默认 low */
  effort: string
}

export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const baseUrl = env.MEERKAT_LLM_BASE_URL ?? env.ANTHROPIC_BASE_URL
  const token = env.MEERKAT_LLM_TOKEN ?? env.ANTHROPIC_AUTH_TOKEN
  const model = env.MEERKAT_LLM_MODEL ?? env.ANTHROPIC_MODEL
  if (baseUrl === undefined || token === undefined || model === undefined) return null
  return { baseUrl, token, model, effort: env.MEERKAT_LLM_EFFORT ?? 'low' }
}

function messagesUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? `${trimmed}/messages` : `${trimmed}/v1/messages`
}

export interface LlmCallResult {
  ok: boolean
  text: string
  error?: string
}

export async function callLlm(prompt: string, cfg: LlmConfig, timeoutMs = 300_000): Promise<LlmCallResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    // 流式 SSE：非流式长思考会撞网关的 headers 超时（真实踩坑：GLM-5.3-flash
    // 单次思考可超 5 分钟），流式逐块返回保活连接。
    const res = await fetch(messagesUrl(cfg.baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': cfg.token,
        authorization: `Bearer ${cfg.token}`,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: 32768,
        reasoning_effort: cfg.effort,
        stream: true,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: controller.signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      return { ok: false, text: '', error: `LLM HTTP ${res.status}：${body.slice(0, 200)}` }
    }
    if (res.body === null) return { ok: false, text: '', error: 'LLM 响应没有 body' }

    let text = ''
    let thinkingLen = 0
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '' || payload === '[DONE]') continue
        try {
          const event = JSON.parse(payload) as {
            type?: string
            delta?: { type?: string; text?: string; thinking?: string }
          }
          if (event.type === 'content_block_delta' && event.delta !== undefined) {
            if (event.delta.type === 'text_delta' && typeof event.delta.text === 'string') text += event.delta.text
            if (event.delta.type === 'thinking_delta' && typeof event.delta.thinking === 'string') thinkingLen += event.delta.thinking.length
          }
        } catch {
          // 非 JSON 行（SSE 注释 / 心跳）忽略
        }
      }
    }
    if (text === '') {
      return {
        ok: false,
        text: '',
        error:
          thinkingLen > 0
            ? 'LLM 只返回了 thinking 没有正文（思考占满预算；可换非思考模型或提高 MEERKAT_LLM_EFFORT 之外的手段）'
            : 'LLM 流式响应没有文本内容',
      }
    }
    return { ok: true, text }
  } catch (err) {
    const message = err instanceof Error && err.name === 'AbortError' ? `LLM 请求超时（${timeoutMs}ms）` : (err as Error).message
    return { ok: false, text: '', error: message }
  } finally {
    clearTimeout(timer)
  }
}
