import { afterEach, describe, expect, it, vi } from 'vitest'
import { McpClient } from '../src/sidepanel/agent/mcp/client'
import { McpOAuthProvider } from '../src/sidepanel/agent/mcp/auth'
import { McpHttpTransport, pickResponseForId } from '../src/sidepanel/agent/mcp/transport'
import { clearMcpAuthEntry, getMcpAuth, saveMcpAuthEntry } from '../src/shared/storage'
import type { OAuthAuthResult } from '../src/shared/types'
import { installChromeMock } from './mocks/chrome'

afterEach(() => vi.unstubAllGlobals())

describe('pickResponseForId', () => {
  it('在 SSE 负载中找到对应 id 的 JSON-RPC 响应', () => {
    const payloads = [
      '{"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
      '{"jsonrpc":"2.0","id":3,"result":{"tools":[]}}',
    ]
    expect(pickResponseForId(payloads, 3)).toEqual({ jsonrpc: '2.0', id: 3, result: { tools: [] } })
  })
  it('找不到时抛错', () => {
    expect(() => pickResponseForId(['{"id":9}'], 3)).toThrow()
  })
})

function stubFetch(handler: (url: string, init: RequestInit) => Response): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) => handler(String(url), init)))
}

const oauthReg = {
  clientId: 'cid-1',
  redirectUri: 'https://ext.chromiumapp.org/',
  authorizationEndpoint: 'https://mcp.notion.com/authorize',
  tokenEndpoint: 'https://mcp.notion.com/token',
}
const oauthEntry: OAuthAuthResult = {
  registration: oauthReg,
  tokens: { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3600_000 },
}

describe('McpClient', () => {

  it('connect 完成 initialize→tools/list，工具以 mcp__server__ 命名空间暴露', async () => {
    stubFetch((_url, init) => {
      const body = JSON.parse(String(init.body))
      if (body.method === 'initialize')
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }),
          { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sid-1' } },
        )
      if (body.method === 'tools/list')
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'search', description: '搜索', inputSchema: { type: 'object' } }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      return new Response(null, { status: 202 })
    })
    const client = new McpClient({ name: 'my srv', url: 'https://mcp.example.com/rpc' })
    await client.connect()
    expect(client.status).toBe('connected')
    expect(client.tools).toHaveLength(1)
    const defs = client.toolDefs()
    expect(defs[0].name).toBe('mcp__my_srv__search')
  })

  it('tools/call 返回文本内容，isError 映射为输出错误', async () => {
    stubFetch((_url, init) => {
      const body = JSON.parse(String(init.body))
      const result =
        body.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: {} }
          : body.method === 'tools/list'
            ? { tools: [{ name: 'search', description: '', inputSchema: {} }] }
            : { content: [{ type: 'text', text: '结果 A' }], isError: false }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const client = new McpClient({ name: 'srv', url: 'https://mcp.example.com/rpc' })
    await client.connect()
    const out = await client.toolDefs()[0].execute(
      { q: 'x' },
      { settings: { baseUrl: '', apiKey: '', model: '', systemPrompt: '', mcpServers: [], maxPageChars: 50000, allowTabEnumeration: false, allowBrowserDataAccess: false, contextUseRawHtml: false } },
    )
    expect(out.text).toBe('结果 A')
    expect(out.isError).toBeFalsy()
  })

  it('连接失败进入 error 状态并抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    const client = new McpClient({ name: 'srv', url: 'https://mcp.example.com/rpc' })
    await expect(client.connect()).rejects.toThrow()
    expect(client.status).toBe('error')
  })
})


describe('McpHttpTransport OAuth（401 刷新重试）', () => {
  function jsonRpc(id: number, result: unknown): Response {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  it('请求携带 Bearer token；401 后刷新并重试一次', async () => {
    let calls = 0
    stubFetch((_url, init) => {
      calls++
      const body = JSON.parse(String(init.body))
      if (calls === 1) return new Response(null, { status: 401 })
      return jsonRpc(body.id, { ok: true })
    })
    const provider = {
      getAccessToken: vi.fn(async () => 'at-1'),
      refresh: vi.fn(async () => 'at-2'),
    }
    const t = new McpHttpTransport('https://mcp.example.com/rpc', {}, provider)
    await t.request('tools/list')
    expect(calls).toBe(2)
    // 重试会再次取 token（此时已是新值），refresh 只做一次
    expect(provider.getAccessToken).toHaveBeenCalledTimes(2)
    expect(provider.refresh).toHaveBeenCalledOnce()
  })

  it('刷新失败时抛出明确错误且只重试一次', async () => {
    let calls = 0
    stubFetch(() => {
      calls++
      return new Response(null, { status: 401 })
    })
    const provider = {
      getAccessToken: vi.fn(async () => 'stale'),
      refresh: vi.fn(async () => undefined),
    }
    const t = new McpHttpTransport('https://mcp.example.com/rpc', {}, provider)
    await expect(t.request('initialize')).rejects.toThrow(/重新登录/)
    expect(calls).toBe(1)
  })

  it('无 authProvider 时 401 直接报错', async () => {
    stubFetch(() => new Response(null, { status: 401 }))
    const t = new McpHttpTransport('https://mcp.example.com/rpc')
    await expect(t.notify('notifications/initialized')).rejects.toThrow('HTTP 401')
  })
})

describe('McpOAuthProvider（token 生命周期）', () => {

  it('token 未过期直接返回，不刷新', async () => {
    installChromeMock()
    const p = new McpOAuthProvider('notion', oauthReg, oauthEntry.tokens)
    expect(await p.getAccessToken()).toBe('at-1')
  })

  it('token 过期自动刷新并写回存储（轮换 refresh token）', async () => {
    installChromeMock()
    const expired = { accessToken: 'old', refreshToken: 'rt-old', expiresAt: Date.now() - 1000 }
    stubFetch((_url, init) => {
      const params = new URLSearchParams(String(init.body))
      expect(params.get('grant_type')).toBe('refresh_token')
      expect(params.get('refresh_token')).toBe('rt-old')
      return Response.json({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 })
    })
    const p = new McpOAuthProvider('notion', oauthReg, expired)
    expect(await p.getAccessToken()).toBe('at-new')
    const saved = await getMcpAuth()
    expect(saved.notion?.tokens).toMatchObject({ accessToken: 'at-new', refreshToken: 'rt-new' })
    expect(saved.notion?.tokens.expiresAt).toBeGreaterThan(Date.now())
  })

  it('invalid_grant 清除本地凭证（下次连接提示重新登录）', async () => {
    installChromeMock()
    await saveMcpAuthEntry('notion', oauthEntry)
    stubFetch(() => Response.json({ error: 'invalid_grant' }, { status: 400 }))
    const p = new McpOAuthProvider('notion', oauthReg, { accessToken: 'old', refreshToken: 'rt-bad', expiresAt: Date.now() - 1 })
    expect(await p.refresh()).toBeUndefined()
    expect((await getMcpAuth()).notion).toBeUndefined()
  })
})

describe('mcpAuth 存取', () => {
  it('按 server 名保存/读取/删除', async () => {
    installChromeMock()
    expect(await getMcpAuth()).toEqual({})
    await saveMcpAuthEntry('a', oauthEntry)
    await saveMcpAuthEntry('b', oauthEntry)
    expect(Object.keys(await getMcpAuth()).sort()).toEqual(['a', 'b'])
    await clearMcpAuthEntry('a')
    expect(Object.keys(await getMcpAuth())).toEqual(['b'])
  })
})
