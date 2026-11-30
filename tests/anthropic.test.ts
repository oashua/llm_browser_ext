import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, createMessageAssembler, listModels, normalizeBaseUrl, streamMessage } from '../src/sidepanel/agent/anthropic'

describe('listModels', () => {
  afterEach(() => vi.unstubAllGlobals())
  const st = { baseUrl: 'https://x.com', apiKey: 'k', model: 'm', systemPrompt: '', mcpServers: [], maxPageChars: 50000, allowTabEnumeration: false, allowBrowserDataAccess: false, contextUseRawHtml: false }

  it('返回排序去重的模型 id 列表', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'glm-4.7' }, { id: 'glm-4.6' }, { id: 'glm-4.7' }] }), { status: 200 })),
    )
    expect(await listModels(st)).toEqual(['glm-4.6', 'glm-4.7'])
  })
  it('非 2xx 抛 ApiError（HTML 错误页同样给定向提示）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 403 })))
    await expect(listModels(st)).rejects.toThrowError(ApiError)
  })
  it('data 缺失或为空返回空数组', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    expect(await listModels(st)).toEqual([])
  })
})

describe('normalizeBaseUrl', () => {
  it('规范的协议根地址保持不变', () => {
    expect(normalizeBaseUrl('https://api.anthropic.com')).toBe('https://api.anthropic.com')
    expect(normalizeBaseUrl('https://open.bigmodel.cn/api/anthropic')).toBe('https://open.bigmodel.cn/api/anthropic')
  })
  it('剥掉尾部斜杠', () => {
    expect(normalizeBaseUrl('https://open.bigmodel.cn/api/anthropic/')).toBe('https://open.bigmodel.cn/api/anthropic')
  })
  it('剥掉误加的尾部 /v1', () => {
    expect(normalizeBaseUrl('https://open.bigmodel.cn/api/anthropic/v1')).toBe('https://open.bigmodel.cn/api/anthropic')
  })
  it('剥掉误加的尾部 /v1/messages', () => {
    expect(normalizeBaseUrl('https://api.anthropic.com/v1/messages')).toBe('https://api.anthropic.com')
  })
  it('首尾空白被裁剪', () => {
    expect(normalizeBaseUrl('  https://x.com  ')).toBe('https://x.com')
  })
})

describe('ApiError HTML 错误页提示', () => {
  it('HTML 响应给出 baseUrl 定向提示并显示请求地址', () => {
    const e = new ApiError(405, '<html><head><title>405 Not Allowed</title></head></html>', 'https://x.com/v1/messages')
    expect(e.message).toContain('baseUrl')
    expect(e.message).toContain('https://x.com/v1/messages')
    expect(e.message).not.toContain('<html')
    expect(e.status).toBe(405)
  })
  it('JSON 错误体保持原始格式', () => {
    const e = new ApiError(401, '{"error":"bad key"}')
    expect(e.message).toContain('401')
    expect(e.message).toContain('bad key')
  })
})

describe('createMessageAssembler', () => {
  it('组装文本块并回调增量', () => {
    const deltas: string[] = []
    const asm = createMessageAssembler((t) => deltas.push(t))
    for (const ev of [
      { type: 'message_start' },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ])
      asm.push(ev)
    const { message, stopReason } = asm.result()
    expect(deltas).toEqual(['你', '好'])
    expect(message).toEqual({ role: 'assistant', content: [{ type: 'text', text: '你好' }] })
    expect(stopReason).toBe('end_turn')
  })

  it('组装 tool_use 块（拼接 partial_json 并解析）', () => {
    const asm = createMessageAssembler()
    for (const ev of [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'list_tabs' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"tab' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'Id":7}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    ])
      asm.push(ev)
    const { message, stopReason } = asm.result()
    expect(message.content[0]).toEqual({ type: 'tool_use', id: 't1', name: 'list_tabs', input: { tabId: 7 } })
    expect(stopReason).toBe('tool_use')
  })

  it('tool_use JSON 不完整时回退为空对象', () => {
    const asm = createMessageAssembler()
    asm.push({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't2', name: 'x' } })
    asm.push({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{bad' } })
    asm.push({ type: 'content_block_stop', index: 0 })
    const { message } = asm.result()
    expect(message.content[0]).toEqual({ type: 'tool_use', id: 't2', name: 'x', input: {} })
  })
})

describe('streamMessage 错误映射', () => {
  afterEach(() => vi.unstubAllGlobals())

  const st = { baseUrl: 'https://x.com', apiKey: 'k', model: 'm', systemPrompt: '', mcpServers: [], maxPageChars: 50000, allowTabEnumeration: false, allowBrowserDataAccess: false, contextUseRawHtml: false }

  it('非 2xx 抛 ApiError 且带状态码', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"bad key"}', { status: 401 })))
    await expect(streamMessage({ settings: st, system: 's', messages: [] })).rejects.toThrowError(ApiError)
    try {
      await streamMessage({ settings: st, system: 's', messages: [] })
    } catch (e) {
      expect((e as ApiError).status).toBe(401)
    }
  })

  it('正常流式响应组装完整消息', async () => {
    const sse =
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n' +
      'data: {"type":"content_block_stop","index":0}\n\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })),
    )
    const { message, stopReason } = await streamMessage({
      settings: st,
      system: 's',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    expect(message.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(stopReason).toBe('end_turn')
  })
})
