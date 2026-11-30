import type { ToolDef } from '../../../shared/types'

export const listTabsTool: ToolDef = {
  name: 'list_tabs',
  description: '列出浏览器全部标签页（ID、标题、URL、是否活动）。用于在 read_tab / get_page_content 前查找 tabId。',
  inputSchema: { type: 'object', properties: {} },
  execute: async (_args, ctx) => {
    const tabs = await chrome.tabs.query({})
    const lines = tabs.map(
      (t) => `- [${t.id}]${t.active ? '(当前)' : ''} ${t.title ?? ''}\n  ${t.url ?? ''}`,
    )
    const note = ctx.currentTabId != null ? `\n\n侧边栏默认上下文标签页 ID: ${ctx.currentTabId}` : ''
    return { text: `浏览器标签页：\n${lines.join('\n')}${note}` }
  },
}

// —— 打开新标签页：输出型动作工具（同下载/通知/朗读，不做开关，结果对用户可见） ——

/** URL 规范化：仅放行 http/https；域名输入自动补 https，其余 scheme 一律拒绝（纯函数便于测试） */
export function normalizeOpenTabUrl(input: unknown): { url?: string; error?: string } {
  if (input == null) return {} // 省略 url = 空白新标签页
  if (typeof input !== 'string' || !input.trim()) return { error: 'url 为空；如需空白新标签页请直接省略该参数' }
  const s = input.trim()
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    // 带scheme：只放行 http/https，挡住 javascript:/data:/file:/chrome: 等（页面提示词注入也借不走这个口子）
    if (!/^https?:\/\//i.test(s)) return { error: `仅支持 http/https 链接，已拒绝：${s.slice(0, 100)}` }
    return { url: s }
  }
  // 无 scheme：形如域名的输入补 https://（「打开 example.com」的自然说法），其余要求完整链接
  if (/^[\w.-]+\.[a-zA-Z]{2,}([/?#].*)?$/.test(s)) return { url: `https://${s}` }
  return { error: `无法识别的网址：${s.slice(0, 100)}；请提供 http(s):// 完整链接或域名` }
}

export const openTabTool: ToolDef = {
  name: 'open_tab',
  description:
    '在当前窗口新建一个浏览器标签页并打开指定网址（仅 http/https）。用户说「打开/帮我打开某个网页」时使用；省略 url 则打开空白新标签页。默认切换到前台让用户立刻看到。',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '完整 http(s) 网址，或域名如 example.com（自动补 https）；省略则开空白页' },
      active: { type: 'boolean', description: '是否切换到新标签页（前台），默认 true' },
    },
  },
  execute: async (args) => {
    const { url, error } = normalizeOpenTabUrl(args.url)
    if (error) return { text: error, isError: true }
    const active = typeof args.active === 'boolean' ? args.active : true
    const tab = await chrome.tabs.create({ ...(url ? { url } : {}), active })
    return { text: `已打开新标签页：${url || tab.url || '（空白页）'}（tabId ${tab.id}）${active ? '' : '（后台）'}` }
  },
}
