import { createSseParser } from '../../../shared/sse'

/** OAuth 认证注入点：transport 每次请求取 token，401 时强制刷新后重试一次 */
export interface McpAuthProvider {
  getAccessToken(): Promise<string | undefined>
  refresh(): Promise<string | undefined>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id?: number
  result?: unknown
  error?: { code: number; message: string }
}

// 在 SSE 负载集合中找出指定 id 的 JSON-RPC 响应（纯函数，便于测试）
export function pickResponseForId(payloads: string[], id: number): JsonRpcResponse {
  for (const p of payloads) {
    try {
      const j = JSON.parse(p)
      if (j && j.id === id && (j.result !== undefined || j.error !== undefined)) return j
    } catch {
      // 跳过非 JSON 负载（如通知）
    }
  }
  throw new Error(`MCP SSE 流中未找到 id=${id} 的响应`)
}

// MCP streamable HTTP transport：POST JSON-RPC，响应为 JSON 或 SSE；可注入 OAuth token
export class McpHttpTransport {
  private static nextId = 0
  sessionId?: string

  constructor(
    private url: string,
    private extraHeaders: Record<string, string> = {},
    private authProvider?: McpAuthProvider,
  ) {}

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      ...this.extraHeaders,
    }
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const token = this.authProvider ? await this.authProvider.getAccessToken() : undefined
    return token ? { authorization: `Bearer ${token}` } : {}
  }

  /** 统一发 POST：附 Bearer；401 时刷新 token 后重试一次（access token 刚过期的常见场景） */
  private async send(body: Record<string, unknown>, label: string, retried: boolean): Promise<Response> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { ...this.headers(), ...(await this.authHeaders()) },
      body: JSON.stringify(body),
    })
    if (res.status === 401 && this.authProvider && !retried) {
      const fresh = await this.authProvider.refresh()
      if (fresh) return this.send(body, label, true)
      throw new Error(`MCP ${label} HTTP 401（OAuth 凭证无效或已过期，请到设置中重新登录）`)
    }
    return res
  }

  async request(method: string, params?: unknown): Promise<any> {
    const id = ++McpHttpTransport.nextId
    const res = await this.send({ jsonrpc: '2.0', id, method, params }, method, false)
    if (!res.ok) throw new Error(`MCP ${method} HTTP ${res.status}`)
    const sid = res.headers.get('mcp-session-id')
    if (sid) this.sessionId = sid
    if (res.status === 202) return null
    const ct = res.headers.get('content-type') ?? ''
    const body: JsonRpcResponse = ct.includes('text/event-stream')
      ? await this.readSseBody(res, id)
      : await res.json()
    if (body.error) throw new Error(`MCP ${method}: ${body.error.message}`)
    return body.result
  }

  async notify(method: string, params?: unknown): Promise<void> {
    const res = await this.send({ jsonrpc: '2.0', method, params }, method, false)
    if (!res.ok && res.status !== 202) throw new Error(`MCP ${method} HTTP ${res.status}`)
  }

  private async readSseBody(res: Response, id: number): Promise<JsonRpcResponse> {
    const payloads: string[] = []
    const feed = createSseParser((d) => payloads.push(d))
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      feed(decoder.decode(value, { stream: true }))
    }
    return pickResponseForId(payloads, id)
  }
}
