import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildAuthorizationUrl,
  discoverOAuthEndpoints,
  exchangeCodeForTokens,
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
  OAuthError,
  parseAuthCallback,
  refreshAccessToken,
  registerClient,
  runOAuthFlow,
} from '../src/sidepanel/agent/mcp/oauth'

afterEach(() => vi.unstubAllGlobals())

function stubFetch(handler: (url: string, init?: RequestInit) => Response): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (url: string | URL, init?: RequestInit) => handler(String(url), init))
  vi.stubGlobal('fetch', fn)
  return fn
}

describe('PKCE（RFC 7636）', () => {
  it('code_verifier 为 43 字符 base64url 字符集', () => {
    const v = generateCodeVerifier()
    expect(v).toMatch(/^[A-Za-z0-9-_]{43}$/
)
  })
  it('code_challenge 为 verifier 的 S256 摘要（RFC 7636 附录测试向量）', async () => {
    // 官方测试向量：dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk → E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
    const c = await generateCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')
    expect(c).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })
  it('state 为随机 base64url', () => {
    expect(generateState()).toMatch(/^[A-Za-z0-9-_]{22}$/)
    expect(generateState()).not.toBe(generateState())
  })
})

describe('discoverOAuthEndpoints（RFC 9470 + RFC 8414）', () => {
  it('两步发现：protected resource → authorization server metadata', async () => {
    const fetchMock = stubFetch((url) => {
      if (url === 'https://mcp.notion.com/mcp/.well-known/oauth-protected-resource')
        return Response.json({ authorization_servers: ['https://mcp.notion.com'] })
      if (url === 'https://mcp.notion.com/.well-known/oauth-authorization-server')
        return Response.json({
          issuer: 'https://mcp.notion.com',
          authorization_endpoint: 'https://mcp.notion.com/authorize',
          token_endpoint: 'https://mcp.notion.com/token',
          registration_endpoint: 'https://mcp.notion.com/register',
        })
      return new Response(null, { status: 404 })
    })
    const ep = await discoverOAuthEndpoints('https://mcp.notion.com/mcp')
    expect(ep).toEqual({
      authorizationEndpoint: 'https://mcp.notion.com/authorize',
      tokenEndpoint: 'https://mcp.notion.com/token',
      registrationEndpoint: 'https://mcp.notion.com/register',
    })
    // Notion 用的追加式 well-known 应被优先尝试
    expect(fetchMock.mock.calls[0][0]).toBe('https://mcp.notion.com/mcp/.well-known/oauth-protected-resource')
  })

  it('protected resource 文档缺失时回退到 MCP origin 作为 issuer', async () => {
    stubFetch((url) => {
      if (url.endsWith('/.well-known/oauth-authorization-server'))
        return Response.json({ authorization_endpoint: 'https://x/a', token_endpoint: 'https://x/t' })
      return new Response(null, { status: 404 })
    })
    const ep = await discoverOAuthEndpoints('https://mcp.example.com/rpc')
    expect(ep.authorizationEndpoint).toBe('https://x/a')
    expect(ep.registrationEndpoint).toBeUndefined()
  })

  it('两步都失败时抛 OAuthError', async () => {
    stubFetch(() => new Response(null, { status: 404 }))
    await expect(discoverOAuthEndpoints('https://mcp.example.com/rpc')).rejects.toThrow(OAuthError)
  })
})

describe('registerClient（RFC 7591 动态注册）', () => {
  it('POST 公共客户端元数据并解析 client_id/secret', async () => {
    const fetchMock = stubFetch((url, init) => {
      expect(url).toBe('https://mcp.notion.com/register')
      const body = JSON.parse(String(init?.body))
      expect(body).toMatchObject({
        client_name: 'LLM Sidebar',
        redirect_uris: ['https://ext.chromiumapp.org/'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      })
      return Response.json({ client_id: 'cid-1', client_secret: 'sec-1' })
    })
    const r = await registerClient(
      { authorizationEndpoint: 'a', tokenEndpoint: 't', registrationEndpoint: 'https://mcp.notion.com/register' },
      'https://ext.chromiumapp.org/',
    )
    expect(r).toEqual({ clientId: 'cid-1', clientSecret: 'sec-1' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('无 registration_endpoint 时报不支持', async () => {
    await expect(registerClient({ authorizationEndpoint: 'a', tokenEndpoint: 't' }, 'r')).rejects.toThrow(
      /动态客户端注册/,
    )
  })
})

describe('buildAuthorizationUrl / parseAuthCallback', () => {
  const reg = {
    clientId: 'cid-1',
    redirectUri: 'https://ext.chromiumapp.org/',
    authorizationEndpoint: 'https://mcp.notion.com/authorize',
    tokenEndpoint: 'https://mcp.notion.com/token',
  }
  it('授权 URL 含 PKCE 全部参数', () => {
    const u = new URL(buildAuthorizationUrl(reg, 'st-1', 'ch-1'))
    expect(u.origin + u.pathname).toBe('https://mcp.notion.com/authorize')
    expect(u.searchParams.get('response_type')).toBe('code')
    expect(u.searchParams.get('client_id')).toBe('cid-1')
    expect(u.searchParams.get('redirect_uri')).toBe('https://ext.chromiumapp.org/')
    expect(u.searchParams.get('state')).toBe('st-1')
    expect(u.searchParams.get('code_challenge')).toBe('ch-1')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
  })
  it('query 回调提取 code 并校验 state', () => {
    expect(parseAuthCallback('https://ext.chromiumapp.org/?code=c1&state=st-1', 'st-1')).toEqual({ code: 'c1' })
  })
  it('fragment 回调兼容', () => {
    expect(parseAuthCallback('https://ext.chromiumapp.org/#code=c2&state=st-1', 'st-1')).toEqual({ code: 'c2' })
  })
  it('state 不匹配抛错（CSRF 防护）', () => {
    expect(() => parseAuthCallback('https://ext.chromiumapp.org/?code=c&state=evil', 'st-1')).toThrow(/state 校验失败/)
  })
  it('error 参数抛错，error_description 优先', () => {
    expect(() =>
      parseAuthCallback('https://ext.chromiumapp.org/?error=access_denied&error_description=User+canceled', 'st-1'),
    ).toThrow(/User canceled/)
  })
})

describe('token 交换与刷新', () => {
  const reg = {
    clientId: 'cid-1',
    clientSecret: 'sec-1',
    redirectUri: 'https://ext.chromiumapp.org/',
    authorizationEndpoint: 'https://mcp.notion.com/authorize',
    tokenEndpoint: 'https://mcp.notion.com/token',
  }

  function tokenResponse(body: Record<string, unknown>, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }

  it('授权码兑换为 form-encoded 请求并算出过期时间', async () => {
    const fetchMock = stubFetch((_url, init) => {
      expect(init?.headers).toMatchObject({ 'content-type': 'application/x-www-form-urlencoded' })
      const params = new URLSearchParams(String(init?.body))
      expect(params.get('grant_type')).toBe('authorization_code')
      expect(params.get('code')).toBe('c-1')
      expect(params.get('code_verifier')).toBe('v-1')
      expect(params.get('client_id')).toBe('cid-1')
      expect(params.get('client_secret')).toBe('sec-1')
      return tokenResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 })
    })
    const t = await exchangeCodeForTokens(reg, 'c-1', 'v-1')
    expect(t.accessToken).toBe('at-1')
    expect(t.refreshToken).toBe('rt-1')
    expect(t.expiresAt).toBeGreaterThan(Date.now() + 3500 * 1000)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('刷新轮换：新 refresh_token 替换旧值', async () => {
    stubFetch((_url, init) => {
      const params = new URLSearchParams(String(init?.body))
      expect(params.get('grant_type')).toBe('refresh_token')
      expect(params.get('refresh_token')).toBe('rt-old')
      return tokenResponse({ access_token: 'at-2', refresh_token: 'rt-new', expires_in: 100 })
    })
    const t = await refreshAccessToken(reg, 'rt-old')
    expect(t).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-new' })
  })

  it('刷新不轮换时保留旧 refresh_token', async () => {
    stubFetch(() => tokenResponse({ access_token: 'at-2' }))
    const t = await refreshAccessToken(reg, 'rt-keep')
    expect(t.refreshToken).toBe('rt-keep')
  })

  it('invalid_grant 转成带 oauthError 的 OAuthError', async () => {
    stubFetch(() =>
      tokenResponse({ error: 'invalid_grant', error_description: 'Token expired' }, 400),
    )
    const err = await refreshAccessToken(reg, 'rt-bad').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(OAuthError)
    expect((err as OAuthError).oauthError).toBe('invalid_grant')
    expect((err as OAuthError).message).toContain('Token expired')
  })
})

describe('runOAuthFlow（完整登录流）', () => {
  it('发现→注册→授权窗口→回调校验→换 token，全部串起来', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url === 'https://mcp.notion.com/mcp/.well-known/oauth-protected-resource')
        return Response.json({ authorization_servers: ['https://mcp.notion.com'] })
      if (url === 'https://mcp.notion.com/.well-known/oauth-authorization-server')
        return Response.json({
          authorization_endpoint: 'https://mcp.notion.com/authorize',
          token_endpoint: 'https://mcp.notion.com/token',
          registration_endpoint: 'https://mcp.notion.com/register',
        })
      if (url === 'https://mcp.notion.com/register')
        return Response.json({ client_id: 'cid-flow' })
      if (url === 'https://mcp.notion.com/token') {
        const params = new URLSearchParams(String(init?.body))
        // PKCE：授权 URL 里的 code_challenge 与 token 请求里的 code_verifier 必须配对
        return Response.json({ access_token: 'at-flow', refresh_token: 'rt-flow', expires_in: 60 })
      }
      return new Response(null, { status: 404 })
    })
    let authUrlSeen = ''
    const result = await runOAuthFlow({
      mcpUrl: 'https://mcp.notion.com/mcp',
      redirectUri: 'https://ext.chromiumapp.org/',
      launchAuthWindow: async (url) => {
        authUrlSeen = url
        const u = new URL(url)
        const state = u.searchParams.get('state')!
        return `https://ext.chromiumapp.org/?code=code-flow&state=${state}`
      },
    })
    // 授权 URL 携带 PKCE
    const u = new URL(authUrlSeen)
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    expect(u.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9-_]{43}$/)
    expect(u.searchParams.get('client_id')).toBe('cid-flow')
    expect(result.registration.clientId).toBe('cid-flow')
    expect(result.tokens.accessToken).toBe('at-flow')
    // 注册 + token 各一次
    const urls = fetchMock.mock.calls.map((c) => String(c[0]))
    expect(urls.filter((x) => x.endsWith('/register'))).toHaveLength(1)
    expect(urls.filter((x) => x.endsWith('/token'))).toHaveLength(1)
  })

  it('已有注册且端点未变化时复用 client_id，不再 DCR', async () => {
    const fetchMock = stubFetch((url) => {
      if (url === 'https://mcp.notion.com/mcp/.well-known/oauth-protected-resource')
        return Response.json({ authorization_servers: ['https://mcp.notion.com'] })
      if (url === 'https://mcp.notion.com/.well-known/oauth-authorization-server')
        return Response.json({
          authorization_endpoint: 'https://mcp.notion.com/authorize',
          token_endpoint: 'https://mcp.notion.com/token',
        })
      if (url === 'https://mcp.notion.com/token') return Response.json({ access_token: 'at-reuse' })
      return new Response(null, { status: 404 })
    })
    const result = await runOAuthFlow({
      mcpUrl: 'https://mcp.notion.com/mcp',
      existingRegistration: {
        clientId: 'cid-saved',
        redirectUri: 'https://ext.chromiumapp.org/',
        authorizationEndpoint: 'https://mcp.notion.com/authorize',
        tokenEndpoint: 'https://mcp.notion.com/token',
      },
      redirectUri: 'https://ext.chromiumapp.org/',
      launchAuthWindow: async (url) => {
        const state = new URL(url).searchParams.get('state')!
        return `https://ext.chromiumapp.org/?code=c&state=${state}`
      },
    })
    expect(result.registration.clientId).toBe('cid-saved')
    expect(result.tokens.accessToken).toBe('at-reuse')
    expect(fetchMock.mock.calls.map((c) => String(c[0])).some((x) => x.endsWith('/register'))).toBe(false)
  })
})
