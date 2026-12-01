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
    await markAgentOpenedTab(tab.id)
    return { text: `已打开新标签页：${url || tab.url || '（空白页）'}（tabId ${tab.id}，可用 close_tab 关闭）${active ? '' : '（后台）'}` }
  },
}

// —— agent 自开标签页登记：close_tab 只允许关自己开的，防止误关用户页面 ——

const OPENED_TABS_KEY = 'agentOpenedTabs'

// 存 chrome.storage.session：面板关闭重开仍在，浏览器重启即清（tab ID 本就随会话失效）
async function getAgentOpenedTabs(): Promise<number[]> {
  const { agentOpenedTabs } = (await chrome.storage.session.get(OPENED_TABS_KEY)) as { agentOpenedTabs?: number[] }
  return Array.isArray(agentOpenedTabs) ? agentOpenedTabs : []
}

async function markAgentOpenedTab(tabId: number | undefined): Promise<void> {
  if (tabId == null) return
  const ids = await getAgentOpenedTabs()
  if (!ids.includes(tabId)) ids.push(tabId)
  await chrome.storage.session.set({ [OPENED_TABS_KEY]: ids.slice(-100) })
}

async function unmarkAgentOpenedTabs(tabIds: number[]): Promise<void> {
  if (!tabIds.length) return
  const remain = (await getAgentOpenedTabs()).filter((id) => !tabIds.includes(id))
  await chrome.storage.session.set({ [OPENED_TABS_KEY]: remain })
}

export const closeTabTool: ToolDef = {
  name: 'close_tab',
  description:
    '关闭标签页，但只能关闭本 agent 通过 open_tab 打开的（用户自己的标签页一律拒绝）。不传参数关闭最近打开的一个；all: true 关闭 agent 打开的全部。已被用户手动关闭的失效 ID 会自动跳过。',
  inputSchema: {
    type: 'object',
    properties: {
      tabId: { type: 'number', description: '要关闭的标签页 ID（必须是 open_tab 返回的）' },
      all: { type: 'boolean', description: '关闭 agent 打开的所有标签页' },
    },
  },
  execute: async (args) => {
    const opened = await getAgentOpenedTabs()
    // 安全边界：指定了 tabId 但非 agent 自开 → 直接拒绝，绝不尝试关闭（登记表空与否同语义）
    if (typeof args.tabId === 'number' && !opened.includes(args.tabId)) {
      return { text: `tabId ${args.tabId} 不是 agent 通过 open_tab 打开的，已拒绝关闭（只能关闭自己打开的标签页）`, isError: true }
    }
    if (!opened.length) return { text: 'agent 没有打开过任何标签页，无可关闭对象', isError: true }
    let targets: number[]
    if (args.all === true) {
      targets = [...opened]
    } else if (typeof args.tabId === 'number') {
      targets = [args.tabId]
    } else {
      targets = [opened[opened.length - 1]]
    }
    const closed: number[] = []
    for (const id of targets) {
      try {
        await chrome.tabs.remove(id)
        closed.push(id)
      } catch {
        // 该 tab 已不存在（多半被用户手动关闭），跳过即可
      }
    }
    await unmarkAgentOpenedTabs(targets)
    const skipped = targets.length - closed.length
    if (!closed.length) return { text: `没有实际关闭任何标签页（${skipped} 个已不存在或不可关闭）`, isError: true }
    const detail = args.all === true || closed.length > 1 ? `${closed.length} 个` : `tabId ${closed[0]}`
    return { text: `已关闭 ${detail} agent 打开的标签页${skipped ? `（跳过 ${skipped} 个已不存在）` : ''}` }
  },
}