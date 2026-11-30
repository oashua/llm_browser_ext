import { afterEach, describe, expect, it, vi } from 'vitest'
import { McpClient } from '../src/sidepanel/agent/mcp/client'
import { McpOAuthProvider } from '../src/sidepanel/agent/mcp/auth'
import { httpErrorMessage, isOriginRejection, McpHttpTransport, pickResponseForId, readErrorDetail } from '../src/sidepanel/agent/mcp/transport'
import { mcpHostnames, originBypassRule } from '../src/sidepanel/agent/mcp/originBypass'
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


describe('错误信息读取（HTTP body 里的 JSON-RPC error 不再被丢弃）', () => {
  it('优先 error.message / message 字段，最后原文截断；空 body 为空串', async () => {
    expect(await readErrorDetail(new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Invalid Origin: abc' } })))).toBe('Invalid Origin: abc')
    expect(await readErrorDetail(new Response('{"message":"nope"}'))).toBe('nope')
    expect(await readErrorDetail(new Response('plain text error'))).toBe('plain text error')
    expect(await readErrorDetail(new Response(null, { status: 401 }))).toBe('')
  })
  it('isOriginRejection 匹配 Notion 与常见变体', () => {
    expect(isOriginRejection('Invalid Origin: abc')).toBe(true)
    expect(isOriginRejection('origin is not allowed')).toBe(true)
    expect(isOriginRejection('Origin is disallowed')).toBe(true)
    expect(isOriginRejection('Forbidden')).toBe(false)
    expect(isOriginRejection('')).toBe(false)
  })
  it('httpErrorMessage 拼接状态码、详情与提示', () => {
    expect(httpErrorMessage('initialize', 403, 'Invalid Origin: abc')).toBe('MCP initialize HTTP 403：Invalid Origin: abc')
    expect(httpErrorMessage('initialize', 401, '', '提示')).toBe('MCP initialize HTTP 401（提示）')
  })
})

describe('originBypass 规则构造（纯函数）', () => {
  it('mcpHostnames 去重并忽略非法 URL', () => {
    expect(mcpHostnames(['https://mcp.notion.com/mcp', 'https://mcp.notion.com/x', 'http://a.com:8080/rpc', 'not a url'])).toEqual(['mcp.notion.com', 'a.com'])
  })
  it('规则限定 host + 扩展 initiator + 仅移除 Origin 头', () => {
    const r = originBypassRule(['mcp.notion.com'], 1, 'ext-id')
    expect(r.condition.requestDomains).toEqual(['mcp.notion.com'])
    expect(r.condition.initiatorDomains).toEqual(['ext-id'])
    expect(r.condition.resourceTypes).toEqual(['xmlhttprequest'])
    expect(r.action.requestHeaders).toEqual([{ header: 'Origin', operation: 'remove' }])
    expect(originBypassRule(['a.com'], 2).condition.initiatorDomains).toBeUndefined()
  })
})

describe('MCP 403 Invalid Origin 自愈（DNR 去 Origin 重试）', () => {
  const forbidden = (msg: string) =>
    new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: msg } }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })
  const ok = (id: number) =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })

  it('403 Invalid Origin → 安装窄规则（initiator 限定本扩展）并重试成功', async () => {
    installChromeMock()
    let calls = 0
    stubFetch((_u, init) => {
      calls++
      const body = JSON.parse(String(init.body))
      return calls === 1 ? forbidden('Invalid Origin: ext-test-id') : ok(body.id)
    })
    await new McpHttpTransport('https://mcp.notion.com/mcp').request('initialize')
    expect(calls).toBe(2)
    const rules = await chrome.declarativeNetRequest.getSessionRules()
    expect(rules).toHaveLength(1)
    expect(rules[0]).toMatchObject({
      condition: { requestDomains: ['mcp.notion.com'], initiatorDomains: ['ext-test-id'], resourceTypes: ['xmlhttprequest'] },
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Origin', operation: 'remove' }] },
    })
  })

  it('窄规则仍被拒 → 降级 host 级规则再试一次，共 3 次请求', async () => {
    installChromeMock()
    let calls = 0
    stubFetch((_u, init) => {
      calls++
      const body = JSON.parse(String(init.body))
      return calls < 3 ? forbidden('Invalid Origin: ext-test-id') : ok(body.id)
    })
    await new McpHttpTransport('https://mcp.notion.com/mcp').request('initialize')
    expect(calls).toBe(3)
    const rules = await chrome.declarativeNetRequest.getSessionRules()
    expect(rules).toHaveLength(2)
    expect(rules[0].condition!.initiatorDomains!).toEqual(['ext-test-id'])
    expect(rules[1].condition!.initiatorDomains).toBeUndefined()
    expect(rules[1].condition!.requestDomains).toEqual(['mcp.notion.com'])
  })

  it('同一 transport 只自愈一轮：降级后仍 403 则带 body 信息抛错', async () => {
    installChromeMock()
    const fetchMock = vi.fn(async () => forbidden('Invalid Origin: ext-test-id'))
    vi.stubGlobal('fetch', fetchMock)
    await expect(new McpHttpTransport('https://mcp.notion.com/mcp').request('initialize')).rejects.toThrow('HTTP 403：Invalid Origin')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('host 随多个 MCP server 累积合并，不互相覆盖', async () => {
    installChromeMock()
    for (const url of ['https://a.example.com/rpc', 'https://b.example.com/rpc']) {
      let calls = 0
      stubFetch((_u, init) => {
        calls++
        const body = JSON.parse(String(init.body))
        return calls === 1 ? forbidden('Invalid Origin: ext') : ok(body.id)
      })
      await new McpHttpTransport(url).request('initialize')
    }
    const rules = await chrome.declarativeNetRequest.getSessionRules()
    expect(rules[0].condition!.requestDomains!.slice().sort()).toEqual(['a.example.com', 'b.example.com'])
  })

  it('非 Origin 原因的 403 不装规则，错误信息带服务端原因', async () => {
    installChromeMock()
    const fetchMock = vi.fn(async () => forbidden('Forbidden'))
    vi.stubGlobal('fetch', fetchMock)
    await expect(new McpHttpTransport('https://mcp.example.com/rpc').request('initialize')).rejects.toThrow('MCP initialize HTTP 403：Forbidden')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await chrome.declarativeNetRequest.getSessionRules()).toEqual([])
  })

  it('DNR 不可用时保留原始 403 信息与提示，不再重试', async () => {
    vi.stubGlobal('chrome', undefined)
    const fetchMock = vi.fn(async () => forbidden('Invalid Origin: ext'))
    vi.stubGlobal('fetch', fetchMock)
    await expect(new McpHttpTransport('https://mcp.notion.com/mcp').request('initialize')).rejects.toThrow(/declarativeNetRequest/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('其他非 2xx 错误信息包含 body 原文', async () => {
    stubFetch(() => new Response('nope', { status: 500 }))
    await expect(new McpHttpTransport('https://mcp.example.com/rpc').request('initialize')).rejects.toThrow('MCP initialize HTTP 500：nope')
  })
})
