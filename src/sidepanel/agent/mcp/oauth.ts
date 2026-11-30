// MCP OAuth 2.0 + PKCE：RFC 9470 受保护资源发现 → RFC 8414 授权服务器元数据 →
// RFC 7591 动态客户端注册 → RFC 7636 PKCE 授权码流。支持 Notion 等个人账号 MCP server；
// 企业静态 token 仍走 headers 路径，两者互不影响。
import type { OAuthAuthResult, OAuthRegistration, OAuthTokens } from '../../../shared/types'

export interface OAuthEndpoints {
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
}

/** OAuth 错误：附加标准 error code（invalid_grant 等判定用） */
export class OAuthError extends Error {
  constructor(message: string, public oauthError?: string) {
    super(message)
    this.name = 'OAuthError'
  }
}

// —— PKCE（RFC 7636）——
function base64Url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** code_verifier：32 字节熵 → 43 字符 base64url（[A-Za-z0-9-_] 是合法子集） */
export function generateCodeVerifier(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return base64Url(bytes)
}

export async function generateCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return base64Url(new Uint8Array(digest))
}

export function generateState(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return base64Url(bytes)
}

// —— 发现（RFC 9470 + RFC 8414）——
async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/** 受保护资源元数据的两种 well-known 位置：Notion 用路径追加式，RFC 9470 文本是插入式，都试 */
function protectedResourceUrls(mcpUrl: string): string[] {
  const u = new URL(mcpUrl)
  const path = u.pathname.replace(/\/$/, '')
  const appended = `${u.origin}${path}/.well-known/oauth-protected-resource`
  const inserted = `${u.origin}/.well-known/oauth-protected-resource${path}`
  return appended === inserted ? [appended] : [appended, inserted]
}

/** 授权服务器元数据（RFC 8414）：issuer 无路径直接拼，有路径插到路径前；追加式兜底 */
function authorizationServerUrls(issuer: string): string[] {
  const u = new URL(issuer)
  const path = u.pathname === '/' ? '' : u.pathname
  const standard = `${u.origin}/.well-known/oauth-authorization-server${path}`
  const appended = `${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`
  return standard === appended ? [standard] : [standard, appended]
}

export async function discoverOAuthEndpoints(mcpUrl: string): Promise<OAuthEndpoints> {
  let authServers: string[] = []
  let lastError = ''
  for (const url of protectedResourceUrls(mcpUrl)) {
    try {
      const doc = await fetchJson(url)
      if (Array.isArray(doc?.authorization_servers) && doc.authorization_servers.length) {
        authServers = doc.authorization_servers.map(String)
        break
      }
      lastError = '响应缺少 authorization_servers'
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
    }
  }
  // 服务器省略受保护资源文档时，直接把 MCP 端点 origin 当 issuer 兜底
  if (!authServers.length) authServers = [new URL(mcpUrl).origin]

  for (const issuer of authServers) {
    for (const url of authorizationServerUrls(issuer)) {
      try {
        const meta = await fetchJson(url)
        if (meta?.authorization_endpoint && meta?.token_endpoint) {
          return {
            authorizationEndpoint: String(meta.authorization_endpoint),
            tokenEndpoint: String(meta.token_endpoint),
            registrationEndpoint: meta.registration_endpoint ? String(meta.registration_endpoint) : undefined,
          }
        }
        lastError = '授权服务器元数据缺少端点'
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
      }
    }
  }
  throw new OAuthError(`无法发现 OAuth 端点（${lastError}）`)
}

// —— 动态客户端注册（RFC 7591）——
export async function registerClient(
  endpoints: OAuthEndpoints,
  redirectUri: string,
): Promise<{ clientId: string; clientSecret?: string }> {
  if (!endpoints.registrationEndpoint) {
    throw new OAuthError('该 MCP server 未开放动态客户端注册，无法自动完成 OAuth 登录')
  }
  const res = await fetch(endpoints.registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'LLM Sidebar',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none', // 浏览器扩展是公共客户端，不保存静态 secret
    }),
  })
  const body = await readJsonBody(res)
  if (!res.ok) throw oauthRequestError('动态客户端注册失败', res.status, body)
  if (!body?.client_id) throw new OAuthError('动态客户端注册响应缺少 client_id')
  return {
    clientId: String(body.client_id),
    clientSecret: body.client_secret !== undefined ? String(body.client_secret) : undefined,
  }
}

// —— 授权 URL 与回调解析 ——
export function buildAuthorizationUrl(reg: OAuthRegistration, state: string, codeChallenge: string): string {
  const u = new URL(reg.authorizationEndpoint)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('client_id', reg.clientId)
  u.searchParams.set('redirect_uri', reg.redirectUri)
  u.searchParams.set('state', state)
  u.searchParams.set('code_challenge', codeChallenge)
  u.searchParams.set('code_challenge_method', 'S256')
  return u.toString()
}

/** 校验回调 URL 的 state 并提取授权码（query / fragment 两种位置都兼容） */
export function parseAuthCallback(redirectUrl: string, expectedState: string): { code: string } {
  const u = new URL(redirectUrl)
  let params = new URLSearchParams(u.search)
  if (!params.get('code') && u.hash) params = new URLSearchParams(u.hash.replace(/^#/, ''))
  const error = params.get('error')
  if (error) throw new OAuthError(`OAuth 授权被拒绝：${params.get('error_description') ?? error}`, error)
  const code = params.get('code')
  if (!code) throw new OAuthError('OAuth 回调缺少授权码')
  if (params.get('state') !== expectedState) {
    throw new OAuthError('OAuth 回调 state 校验失败（可能存在请求伪造，请重试登录）')
  }
  return { code }
}

// —— token 请求（授权码兑换 / 刷新）——
async function readJsonBody(res: Response): Promise<any> {
  const text = await res.text()
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null // 兼容非 JSON 错误响应
  }
}

function oauthRequestError(label: string, status: number, body: any): OAuthError {
  const desc = body?.error_description ?? body?.error ?? `HTTP ${status}`
  return new OAuthError(`${label}：${desc}`, body?.error ? String(body.error) : undefined)
}

function parseTokens(body: any, previous?: OAuthTokens): OAuthTokens {
  const expiresIn = typeof body?.expires_in === 'number' ? body.expires_in : undefined
  return {
    accessToken: String(body.access_token),
    // refresh token 轮换：响应未返回新值时保留旧的（RFC 6749 §6 允许不轮换）
    refreshToken: body.refresh_token !== undefined ? String(body.refresh_token) : previous?.refreshToken,
    expiresAt: expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined,
  }
}

export async function exchangeCodeForTokens(
  reg: OAuthRegistration,
  code: string,
  codeVerifier: string,
): Promise<OAuthTokens> {
  const body = await tokenRequest(
    reg.tokenEndpoint,
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: reg.redirectUri,
      client_id: reg.clientId,
      code_verifier: codeVerifier,
      ...(reg.clientSecret ? { client_secret: reg.clientSecret } : {}),
    },
    'OAuth 授权码兑换失败',
  )
  return parseTokens(body)
}

export async function refreshAccessToken(
  reg: OAuthRegistration,
  refreshToken: string,
): Promise<OAuthTokens> {
  const body = await tokenRequest(
    reg.tokenEndpoint,
    {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: reg.clientId,
      ...(reg.clientSecret ? { client_secret: reg.clientSecret } : {}),
    },
    'OAuth token 刷新失败',
  )
  return parseTokens(body, { accessToken: '', refreshToken })
}

async function tokenRequest(endpoint: string, params: Record<string, string>, label: string): Promise<any> {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  })
  const body = await readJsonBody(res)
  if (!res.ok) throw oauthRequestError(label, res.status, body)
  if (!body?.access_token) throw new OAuthError(`${label}：响应缺少 access_token`)
  return body
}

// —— 完整登录流（发现→注册→授权窗口→换 token）——
export interface OAuthFlowInput {
  mcpUrl: string
  existingRegistration?: OAuthRegistration
  redirectUri: string
  /** 打开授权窗口并等待回调 URL（生产环境用 chrome.identity.launchWebAuthFlow，测试注入 mock） */
  launchAuthWindow: (url: string) => Promise<string>
}

export async function runOAuthFlow(input: OAuthFlowInput): Promise<OAuthAuthResult> {
  const endpoints = await discoverOAuthEndpoints(input.mcpUrl)
  // 已注册且端点未变化时复用 client_id，避免每次登录都创建新客户端
  let reg = input.existingRegistration
  if (reg && (reg.authorizationEndpoint !== endpoints.authorizationEndpoint || reg.tokenEndpoint !== endpoints.tokenEndpoint)) {
    reg = undefined
  }
  if (!reg) {
    const { clientId, clientSecret } = await registerClient(endpoints, input.redirectUri)
    reg = { clientId, clientSecret, redirectUri: input.redirectUri, ...endpoints }
  }
  const verifier = generateCodeVerifier()
  const codeChallenge = await generateCodeChallenge(verifier)
  const state = generateState()
  const responseUrl = await input.launchAuthWindow(buildAuthorizationUrl(reg, state, codeChallenge))
  const { code } = parseAuthCallback(responseUrl, state)
  const tokens = await exchangeCodeForTokens(reg, code, verifier)
  return { registration: reg, tokens }
}

// —— chrome.identity 封装：扩展实际使用的入口 ——
export async function launchIdentityAuthWindow(url: string): Promise<string> {
  // @types/chrome 是 callback 签名，MV3 实际返回 Promise；包一层两者都兼容
  return new Promise<string>((resolve, reject) => {
    chrome.identity.launchWebAuthFlow({ url, interactive: true }, (responseUrl?: string) => {
      const lastError = (chrome.runtime as any)?.lastError?.message
      if (lastError || !responseUrl) reject(new OAuthError(`授权窗口异常${lastError ? `：${lastError}` : ''}`))
      else resolve(responseUrl)
    })
  })
}

/** 设置面板「登录」按钮入口：用 chrome.identity 弹授权窗口完成整条 OAuth 流 */
export async function loginMcpServer(mcpUrl: string, existing?: OAuthAuthResult): Promise<OAuthAuthResult> {
  return runOAuthFlow({
    mcpUrl,
    existingRegistration: existing?.registration,
    redirectUri: chrome.identity.getRedirectURL(),
    launchAuthWindow: launchIdentityAuthWindow,
  })
}
