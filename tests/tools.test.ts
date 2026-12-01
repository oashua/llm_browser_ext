import { afterEach, describe, expect, it } from 'vitest'
import { installChromeMock } from './mocks/chrome'
import { formatPageContent } from '../src/sidepanel/agent/context'
import { fetchPageContent } from '../src/sidepanel/agent/tools/pageContent'
import { dispatchTool } from '../src/sidepanel/agent/tools/registry'
import type { Settings, ToolContext } from '../src/shared/types'

afterEach(() => {
  delete (globalThis as Record<string, unknown>).chrome
})

const settings: Settings = {
  baseUrl: '', apiKey: '', model: '', systemPrompt: '', mcpServers: [], maxPageChars: 50000,
  allowTabEnumeration: false, allowBrowserDataAccess: false, contextUseRawHtml: false,
}
const ctx: ToolContext = { settings, currentTabId: 1 }

const page = {
  title: 'T', url: 'https://a.com', description: '', text: '正文', images: [],
}

function mockChromeForTabs(): void {
  installChromeMock({
    tabs: {
      query: async () => [
        { id: 1, title: '标签一', url: 'https://a.com', active: true },
        { id: 2, title: '标签二', url: 'https://b.com', active: false },
      ],
      get: async (id: number) => ({ id, title: 't', url: id === 2 ? 'chrome://settings' : 'https://a.com' }),
    },
    scripting: {
      executeScript: async (inj: { args?: unknown[] }) =>
        // 按注入参数分流：带 selector 的走 HTML 提取，否则走内容提取
        [{ result: inj.args?.length ? '<main>正文</main>' : page }],
    },
  })
}

describe('fetchPageContent', () => {
  it('默认取当前活动标签页并注入提取', async () => {
    mockChromeForTabs()
    const pc = await fetchPageContent()
    expect(pc.text).toBe('正文')
  })
  it('chrome:// 内部页面拒绝提取', async () => {
    mockChromeForTabs()
    await expect(fetchPageContent(2)).rejects.toThrow('不支持内容提取')
  })
})

describe('浏览数据工具（历史/书签/最近关闭）', () => {
  const onCtx = { ...ctx, settings: { ...settings, allowBrowserDataAccess: true } }

  function mockChromeForBrowserData(): void {
    installChromeMock({
      history: {
        search: async () => [
          { title: 'Vite 文档', url: 'https://vite.dev/guide/', lastVisitTime: 1763000000000, visitCount: 3 },
          { title: '', url: 'https://example.com/x', lastVisitTime: undefined },
        ],
      },
      bookmarks: {
        getTree: async () => [
          {
            id: '0', title: '', children: [
              {
                id: '1', title: '开发', children: [
                  { id: '2', title: 'MDN', url: 'https://developer.mozilla.org/' },
                  { id: '3', title: '', url: 'https://github.com/' },
                ],
              },
            ],
          },
        ],
      },
      sessions: {
        getRecentlyClosed: async () => [
          { tab: { title: '刚关的页', url: 'https://a.com/closed' } },
          { window: { tabs: [{ title: 'W1', url: 'https://w1.com' }, { title: 'W2', url: 'https://w2.com' }] } },
        ],
      },
    })
  }

  it('开关默认关闭：三个工具不可见；开启后可用', async () => {
    mockChromeForBrowserData()
    const off = await dispatchTool('search_history', { text: 'vite' }, ctx, [])
    expect(off.isError).toBe(true)
    const on = await dispatchTool('search_history', { text: 'vite' }, onCtx, [])
    expect(on.isError).toBeFalsy()
  })

  it('search_history 列出访问时间与次数', async () => {
    mockChromeForBrowserData()
    const out = await dispatchTool('search_history', { text: 'vite' }, onCtx, [])
    expect(out.text).toContain('Vite 文档')
    expect(out.text).toContain('访问 3 次')
    expect(out.text).toContain('https://vite.dev/guide/')
  })

  it('search_bookmarks 显示文件夹路径并按关键词过滤', async () => {
    mockChromeForBrowserData()
    const out = await dispatchTool('search_bookmarks', { text: 'mdn' }, onCtx, [])
    expect(out.text).toContain('[开发] MDN')
    expect(out.text).not.toContain('github.com')
    // 空关键词列出全部
    const all = await dispatchTool('search_bookmarks', {}, onCtx, [])
    expect(all.text).toContain('github.com')
  })

  it('list_recently_closed 区分标签页与窗口', async () => {
    mockChromeForBrowserData()
    const out = await dispatchTool('list_recently_closed', {}, onCtx, [])
    expect(out.text).toContain('- 标签页 刚关的页')
    expect(out.text).toContain('窗口（2 个标签页）')
  })
})

describe('本地输出工具（下载/通知/朗读）', () => {
  it('download_text 以 data URL 下载并安全化文件名', async () => {
    const calls: Array<{ url: string; filename: string }> = []
    installChromeMock({
      downloads: { download: async (o: { url: string; filename: string }) => { calls.push(o); return 7 } },
    })
    const out = await dispatchTool('download_text', { text: '# 总结\n内容', filename: 'a/b:报告?.md' }, ctx, [])
    expect(out.isError).toBeFalsy()
    expect(out.text).toContain('下载 ID 7')
    expect(calls).toHaveLength(1)
    expect(calls[0].filename).toBe('a_b_报告_.md')
    expect(calls[0].url).toBe(`data:text/markdown;charset=utf-8,${encodeURIComponent('# 总结\n内容')}`)
  })

  it('download_text 空文本报错、缺省文件名兜底', async () => {
    const calls: Array<{ filename: string }> = []
    installChromeMock({
      downloads: { download: async (o: { filename: string }) => { calls.push(o); return 1 } },
    })
    const empty = await dispatchTool('download_text', { text: '  ' }, ctx, [])
    expect(empty.isError).toBe(true)
    const out = await dispatchTool('download_text', { text: 'x' }, ctx, [])
    expect(calls[0].filename).toBe('llm-sidebar.md')
    expect(out.isError).toBeFalsy()
  })

  it('notify 发送 basic 通知，空正文报错', async () => {
    const created: Array<Record<string, unknown>> = []
    installChromeMock({
      notifications: { create: async (o: Record<string, unknown>) => { created.push(o); return 'id-1' } },
    })
    const empty = await dispatchTool('notify', { message: '' }, ctx, [])
    expect(empty.isError).toBe(true)
    const out = await dispatchTool('notify', { message: '完成了' }, ctx, [])
    expect(out.isError).toBeFalsy()
    expect(created[0].type).toBe('basic')
    expect(created[0].title).toBe('LLM Sidebar')
    expect(created[0].message).toBe('完成了')
    expect(String(created[0].iconUrl)).toMatch(/^data:image\/png;base64,/)
  })

  it('speak 调用 TTS 并把语速限制在 0.5–2', async () => {
    const spoken: Array<{ text: string; opts?: { rate?: number; lang?: string } }> = []
    installChromeMock({
      tts: { speak: (text: string, opts: { rate?: number }, cb: () => void) => { spoken.push({ text, opts }); cb() } },
    })
    const out = await dispatchTool('speak', { text: '读这段', rate: 5, lang: 'zh-CN' }, ctx, [])
    expect(out.isError).toBeFalsy()
    expect(spoken[0].text).toBe('读这段')
    expect(spoken[0].opts?.rate).toBe(2)
    expect(spoken[0].opts?.lang).toBe('zh-CN')
    const empty = await dispatchTool('speak', { text: '' }, ctx, [])
    expect(empty.isError).toBe(true)
  })
})

describe('dispatchTool', () => {
  it('标签页枚举开关：默认关闭，开启后 list_tabs/read_tab 可用', async () => {
    mockChromeForTabs()
    // 默认（allowTabEnumeration 缺省为 false）：不可用
    const off = await dispatchTool('list_tabs', {}, ctx, [])
    expect(off.isError).toBe(true)
    // 开启后：可枚举
    const onCtx = { ...ctx, settings: { ...settings, allowTabEnumeration: true } }
    const on = await dispatchTool('list_tabs', {}, onCtx, [])
    expect(on.isError).toBeFalsy()
    expect(on.text).toContain('标签一')
    // read_tab 走注入提取
    const read = await dispatchTool('read_tab', { tabId: 1 }, onCtx, [])
    expect(read.isError).toBeFalsy()
    expect(read.text).toContain('正文')
  })
  it('get_page_content 输出格式化页面', async () => {
    mockChromeForTabs()
    const out = await dispatchTool('get_page_content', {}, ctx, [])
    expect(out.text).toBe(formatPageContent(page, 50000))
  })
  it('get_page_html 返回 HTML 块；选择器无匹配报错', async () => {
    mockChromeForTabs()
    const out = await dispatchTool('get_page_html', { selector: 'main' }, ctx, [])
    expect(out.isError).toBeFalsy()
    expect(out.text).toContain('<page-html selector="main"')
    expect(out.text).toContain('<main>正文</main>')
    // 无匹配（executeScript 返回 null → 非 string）
    const chrome2 = (globalThis as any).chrome
    chrome2.scripting.executeScript = async () => [{ result: null }]
    const miss = await dispatchTool('get_page_html', { selector: '.x' }, ctx, [])
    expect(miss.isError).toBe(true)
    expect(miss.text).toContain('未匹配到元素')
  })
  it('未知工具返回错误输出', async () => {
    mockChromeForTabs()
    const out = await dispatchTool('nope', {}, ctx, [])
    expect(out.isError).toBe(true)
  })
  it('外部工具（MCP 命名空间）正常分发', async () => {
    mockChromeForTabs()
    const fake = {
      name: 'mcp__srv__echo', description: '', inputSchema: {},
      execute: async (args: Record<string, unknown>) => ({ text: String(args.v) }),
    }
    const out = await dispatchTool('mcp__srv__echo', { v: 42 }, ctx, [fake])
    expect(out.text).toBe('42')
  })
})

describe('settings 工具', () => {
  const base: Settings = { ...settings, apiKey: 'sk-secret', model: 'glm-4.6' }

  it('get_settings 脱敏 apiKey', async () => {
    const out = await dispatchTool('get_settings', {}, { settings: base }, [])
    expect(out.text).not.toContain('sk-secret')
    expect(out.text).toContain('glm-4.6')
  })

  it('update_settings 应用 patch 并回显新配置', async () => {
    const applied: unknown[] = []
    const out = await dispatchTool(
      'update_settings',
      { model: 'glm-4.7', maxPageChars: 20000 },
      {
        settings: base,
        updateSettings: async (patch) => {
          applied.push(patch)
          return { ...base, ...patch }
        },
      },
      [],
    )
    expect(out.isError).toBeFalsy()
    expect(applied).toEqual([{ model: 'glm-4.7', maxPageChars: 20000 }])
    expect(out.text).toContain('glm-4.7')
    expect(out.text).not.toContain('sk-secret')
  })

  it('update_settings 拒绝修改 apiKey/baseUrl', async () => {
    for (const key of ['apiKey', 'baseUrl']) {
      const out = await dispatchTool('update_settings', { [key]: 'x' }, { settings: base }, [])
      expect(out.isError).toBe(true)
      expect(out.text).toContain(key)
    }
  })

  it('update_settings 拒绝未知字段与非法类型', async () => {
    const bad = await dispatchTool('update_settings', { nope: 1 }, { settings: base }, [])
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('未知配置项')
    const badType = await dispatchTool('update_settings', { model: 123 }, { settings: base }, [])
    expect(badType.isError).toBe(true)
    expect(badType.text).toContain('model')
    const badMcp = await dispatchTool('update_settings', { mcpServers: [{ name: 'x' }] }, { settings: base }, [])
    expect(badMcp.isError).toBe(true)
  })

  it('update_settings 未注入回调时报错', async () => {
    const out = await dispatchTool('update_settings', { model: 'm' }, { settings: base }, [])
    expect(out.isError).toBe(true)
  })
})

describe('open_tab（新建标签页，输出型动作）', () => {
  function mockTabsCreate(): Array<{ url?: string; active?: boolean }> {
    const calls: Array<{ url?: string; active?: boolean }> = []
    installChromeMock({
      tabs: {
        create: async (o: { url?: string; active?: boolean }) => {
          calls.push(o)
          return { id: 9, url: o.url ?? '', title: '' }
        },
      },
    })
    return calls
  }

  it('打开 http/https 链接，默认前台并回显 tabId', async () => {
    const calls = mockTabsCreate()
    const out = await dispatchTool('open_tab', { url: 'https://example.com/a' }, ctx, [])
    expect(out.isError).toBeFalsy()
    expect(calls).toEqual([{ url: 'https://example.com/a', active: true }])
    expect(out.text).toContain('tabId 9')
  })

  it('域名自动补 https；active:false 后台打开', async () => {
    const calls = mockTabsCreate()
    await dispatchTool('open_tab', { url: 'example.com' }, ctx, [])
    await dispatchTool('open_tab', { url: 'https://example.com', active: false }, ctx, [])
    expect(calls[0]).toEqual({ url: 'https://example.com', active: true })
    expect(calls[1]).toEqual({ url: 'https://example.com', active: false })
  })

  it('省略 url 打开空白新标签页', async () => {
    const calls = mockTabsCreate()
    const out = await dispatchTool('open_tab', {}, ctx, [])
    expect(out.isError).toBeFalsy()
    expect(calls).toEqual([{ active: true }])
    expect(out.text).toContain('空白页')
  })

  it('拒绝非 http/https scheme 与无法识别输入，不产生任何标签页', async () => {
    const calls = mockTabsCreate()
    for (const url of ['javascript:alert(1)', 'file:///C:/x', 'chrome://settings', 'data:text/html,x']) {
      const out = await dispatchTool('open_tab', { url }, ctx, [])
      expect(out.isError).toBe(true)
    }
    // scheme 大小写不敏感：HTTPS:// 放行后单独弹出
    const upper = await dispatchTool('open_tab', { url: 'HTTPS://example.com' }, ctx, [])
    expect(upper.isError).toBeFalsy()
    calls.pop()
    const bad = await dispatchTool('open_tab', { url: '随便一句话' }, ctx, [])
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('无法识别')
    expect(calls).toEqual([])
  })

  it('不受 allowTabEnumeration 开关限制（默认关闭也可用）', async () => {
    const calls = mockTabsCreate()
    const out = await dispatchTool('open_tab', { url: 'https://a.com' }, ctx, []) // settings.allowTabEnumeration === false
    expect(out.isError).toBeFalsy()
    expect(calls).toHaveLength(1)
  })

  it('tabs.create 失败时返回错误输出而非抛异常', async () => {
    installChromeMock({
      tabs: { create: async () => { throw new Error('Tabs cannot be edited right now') } },
    })
    const out = await dispatchTool('open_tab', { url: 'https://a.com' }, ctx, [])
    expect(out.isError).toBe(true)
    expect(out.text).toContain('Tabs cannot be edited')
  })
})

describe('close_tab（仅能关闭 agent 自开标签页）', () => {
  function mockTabs(): { removed: number[] } {
    const removed: number[] = []
    let nextId = 100
    installChromeMock({
      tabs: {
        create: async (o: { url?: string; active?: boolean }) => ({ id: nextId++, url: o.url ?? '', title: '' }),
        remove: async (id: number) => {
          removed.push(id)
        },
      },
    })
    return { removed }
  }

  it('open_tab 登记 tabId；close_tab 按 tabId 关闭并清除登记', async () => {
    const { removed } = mockTabs()
    const opened = await dispatchTool('open_tab', { url: 'https://example.com' }, ctx, [])
    expect(opened.text).toContain('close_tab')
    const closed = await dispatchTool('close_tab', { tabId: 100 }, ctx, [])
    expect(closed.isError).toBeFalsy()
    expect(removed).toEqual([100])
    // 登记已清除：再关同一个会被拒绝
    const again = await dispatchTool('close_tab', { tabId: 100 }, ctx, [])
    expect(again.isError).toBe(true)
    expect(again.text).toContain('拒绝')
  })

  it('拒绝关闭非 agent 打开的 tabId（remove 不被调用）', async () => {
    const { removed } = mockTabs()
    await dispatchTool('open_tab', { url: 'https://a.com' }, ctx, []) // 仅登记 100
    const out = await dispatchTool('close_tab', { tabId: 7 }, ctx, [])
    expect(out.isError).toBe(true)
    expect(out.text).toContain('拒绝')
    expect(removed).toEqual([])
  })

  it('不传参数关闭最近打开的一个（LIFO）', async () => {
    const { removed } = mockTabs()
    await dispatchTool('open_tab', { url: 'https://a.com' }, ctx, [])
    await dispatchTool('open_tab', { url: 'https://b.com' }, ctx, [])
    const out = await dispatchTool('close_tab', {}, ctx, [])
    expect(out.isError).toBeFalsy()
    expect(removed).toEqual([101])
  })

  it('all:true 关闭全部并跳过已不存在的失效 ID', async () => {
    const removed: number[] = []
    let nextId = 100
    installChromeMock({
      tabs: {
        create: async (o: { url?: string }) => ({ id: nextId++, url: o.url ?? '', title: '' }),
        remove: async (id: number) => {
          if (id === 100) throw new Error('No tab with id: 100.') // 用户已手动关掉
          removed.push(id)
        },
      },
    })
    await dispatchTool('open_tab', { url: 'https://a.com' }, ctx, [])
    await dispatchTool('open_tab', { url: 'https://b.com' }, ctx, [])
    const out = await dispatchTool('close_tab', { all: true }, ctx, [])
    expect(out.isError).toBeFalsy()
    expect(removed).toEqual([101])
    expect(out.text).toContain('跳过 1 个')
    // 全部清理后再 all:true → 无可关对象
    const empty = await dispatchTool('close_tab', { all: true }, ctx, [])
    expect(empty.isError).toBe(true)
  })

  it('从未打开过任何标签页时报错', async () => {
    mockTabs()
    const out = await dispatchTool('close_tab', {}, ctx, [])
    expect(out.isError).toBe(true)
    expect(out.text).toContain('没有打开过')
  })
})
