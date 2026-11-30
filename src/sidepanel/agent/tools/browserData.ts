import type { ToolDef } from '../../../shared/types'

// —— 浏览数据工具（历史/书签/最近关闭）——
// 均受 settings.allowBrowserDataAccess 开关保护（registry 按开关注册），默认不可见

const DAY_MS = 24 * 60 * 60 * 1000

function fmtTime(ts?: number): string {
  if (!ts) return '未知时间'
  return new Date(ts).toLocaleString()
}

export const searchHistoryTool: ToolDef = {
  name: 'search_history',
  description:
    '搜索用户的浏览历史（按关键词过滤标题与 URL；空字符串返回最近的浏览记录）。用于「我之前看过/找过我昨天打开的那篇文章」类问题。',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '关键词，空串表示不限' },
      days: { type: 'number', description: '回溯天数，默认 7' },
      maxResults: { type: 'number', description: '最多返回条数，默认 20，上限 100' },
    },
  },
  execute: async (args) => {
    const text = typeof args.text === 'string' ? args.text : ''
    const days = typeof args.days === 'number' && args.days > 0 ? args.days : 7
    const maxResults = Math.min(Math.max(Math.round(Number(args.maxResults) || 20), 1), 100)
    const items = await chrome.history.search({
      text,
      startTime: Date.now() - days * DAY_MS,
      maxResults,
    })
    if (!items.length) return { text: `最近 ${days} 天内没有匹配「${text || '*'}」的浏览记录` }
    const lines = items.map(
      (h) => `- ${fmtTime(h.lastVisitTime)}${h.visitCount ? `（访问 ${h.visitCount} 次）` : ''} ${h.title ?? ''}\n  ${h.url ?? ''}`,
    )
    return { text: `浏览历史（最近 ${days} 天，${items.length} 条）：\n${lines.join('\n')}` }
  },
}

// 书签树展开为带文件夹路径的列表，按 title/url 子串过滤（大小写不敏感）
function flattenBookmarks(
  nodes: chrome.bookmarks.BookmarkTreeNode[],
  parents: string[],
  out: Array<{ path: string; title: string; url: string }>,
): void {
  for (const n of nodes) {
    if (n.url) {
      const title = n.title || n.url
      out.push({ path: parents.join('/') || '书签栏', title, url: n.url })
    } else if (n.children?.length) {
      flattenBookmarks(n.children, n.title ? [...parents, n.title] : parents, out)
    }
  }
}

export const searchBookmarksTool: ToolDef = {
  name: 'search_bookmarks',
  description: '搜索用户的书签（关键词匹配标题与 URL，显示所在文件夹路径；空字符串列出全部）。可配合 read_tab 打开对应的标签页。',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '关键词，空串表示列出全部' },
      maxResults: { type: 'number', description: '最多返回条数，默认 30，上限 100' },
    },
  },
  execute: async (args) => {
    const q = (typeof args.text === 'string' ? args.text : '').trim().toLowerCase()
    const maxResults = Math.min(Math.max(Math.round(Number(args.maxResults) || 30), 1), 100)
    const [root] = await chrome.bookmarks.getTree()
    const all: Array<{ path: string; title: string; url: string }> = []
    flattenBookmarks(root.children ?? [], [], all)
    const hits = q ? all.filter((b) => `${b.title}\n${b.url}`.toLowerCase().includes(q)) : all
    const shown = hits.slice(0, maxResults)
    if (!shown.length) return { text: `书签中没有匹配「${args.text ?? ''}」的条目` }
    const lines = shown.map((b) => `- [${b.path}] ${b.title}\n  ${b.url}`)
    const more = hits.length > shown.length ? `\n\n（共 ${hits.length} 条，仅显示前 ${shown.length} 条）` : ''
    return { text: `书签（${shown.length}/${hits.length} 条）：\n${lines.join('\n')}${more}` }
  },
}

export const listRecentlyClosedTool: ToolDef = {
  name: 'list_recently_closed',
  description: '列出最近关闭的标签页与窗口（标题 + URL）。用于「我不小心关掉的那个标签页」「刚才那个页面是什么地址」类问题。',
  inputSchema: {
    type: 'object',
    properties: { maxResults: { type: 'number', description: '最多返回条目数，默认 10' } },
  },
  execute: async (args) => {
    const maxResults = Math.min(Math.max(Math.round(Number(args.maxResults) || 10), 1), 25)
    const closed = await chrome.sessions.getRecentlyClosed({ maxResults })
    if (!closed.length) return { text: '没有最近关闭的标签页或窗口记录' }
    const lines: string[] = []
    for (const entry of closed) {
      if ('tab' in entry && entry.tab) {
        lines.push(`- 标签页 ${entry.tab.title ?? ''}\n  ${entry.tab.url ?? ''}`)
      } else if ('window' in entry && entry.window?.tabs?.length) {
        const tabs = entry.window.tabs.map((t) => `${t.title ?? ''} (${t.url ?? ''})`).join('；')
        lines.push(`- 窗口（${entry.window.tabs.length} 个标签页）：${tabs}`)
      }
    }
    return { text: `最近关闭（${lines.length} 条）：\n${lines.join('\n')}` }
  },
}
