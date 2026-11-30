import { createSseParser } from '../../../shared/sse'
import { installOriginBypass } from './originBypass'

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

/** 读非 2xx 响应 body，优先取 JSON-RPC error.message（Notion 的 403 原因写在这里） */
export async function readErrorDetail(res: Response): Promise<string> {
  try {
    const text = (await res.text()).trim()
    if (!text) return ''
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
      if (typeof j.error === 'string') return j.error
      if (j.error?.message) return String(j.error.message)
      if (j.message) return String(j.message)
    } catch {
      // 非 JSON，直接截断原文
    }
    return text.slice(0, 300)
  } catch {
    return ''
  }
}

/** 服务端明确因 Origin 拒绝（Notion hosted MCP 2026-08 起的行为） */
export function isOriginRejection(detail: string): boolean {
  return /invalid origin|disallowed origin|origin (is )?(not|dis) ?allowed|unauthorized origin/i.test(detail)
}

export function httpErrorMessage(label: string, status: number, detail: string, hint?: string): string {
  return `MCP ${label} HTTP ${status}${detail ? `：${detail}` : ''}${hint ? `（${hint}）` : ''}`
}

// MCP streamable HTTP transport：POST JSON-RPC，响应为 JSON 或 SSE；可注入 OAuth token
export class McpHttpTransport {
  private static nextId = 0
  sessionId?: string
  /** Origin 自愈阶段：0 未处理，1 已用窄规则重试，2 已降级 host 级规则重试（防循环） */
  private originFallbackStage = 0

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

  /**
   * 403 Invalid Origin 自愈：浏览器强制给扩展 fetch 加 Origin，服务端（Notion）拒绝。
   * 先装「限定本扩展 initiator」的去 Origin 会话规则重试；仍被拒再降级 host 级规则重试一次。
   * 非 Origin 原因的 403 直接抛带 body 的错误；DNR 不可用时同样抛错（信息里已有原因）。
   */
  private async sendWithOriginFallback(body: Record<string, unknown>, label: string): Promise<Response> {
    let res = await this.send(body, label, false)
    while (res.status === 403 && this.originFallbackStage < 2) {
      const detail = await readErrorDetail(res)
      if (!isOriginRejection(detail)) throw new Error(httpErrorMessage(label, 403, detail))
      const hostWide = this.originFallbackStage === 1
      this.originFallbackStage++
      const installed = await installOriginBypass([this.url], { hostWide })
      if (!installed) {
        throw new Error(
          httpErrorMessage(label, 403, detail, '无法用 declarativeNetRequest 移除扩展 Origin，请更新 Chrome 后重载扩展'),
        )
      }
      res = await this.send(body, label, false)
    }
    return res
  }

  async request(method: string, params?: unknown): Promise<any> {
    const id = ++McpHttpTransport.nextId
    const res = await this.sendWithOriginFallback({ jsonrpc: '2.0', id, method, params }, method)
    if (!res.ok) throw new Error(httpErrorMessage(method, res.status, await readErrorDetail(res)))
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
    const res = await this.sendWithOriginFallback({ jsonrpc: '2.0', method, params }, method)
    if (!res.ok && res.status !== 202) throw new Error(httpErrorMessage(method, res.status, await readErrorDetail(res)))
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
