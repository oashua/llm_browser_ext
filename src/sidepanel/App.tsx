import { useEffect, useRef, useState } from 'preact/hooks'
import { composeSystem, formatPageContent, formatPageHtml } from './agent/context'
import { runAgentLoop } from './agent/loop'
import { McpClient } from './agent/mcp/client'
import { createOAuthProvider } from './agent/mcp/auth'
import { loginMcpServer } from './agent/mcp/oauth'
import { fetchPageContent, fetchPageHtml } from './agent/tools/pageContent'
import { builtinTools } from './agent/tools/registry'
import { Chat } from './components/Chat'
import { IconSettings } from './components/icons'
import { lastUserQuery } from './components/lastUser'
import { SettingsView, type McpStatus } from './components/Settings'
import { TabPicker, type PickerTab } from './components/TabPicker'
import { clearMcpAuthEntry, clearSession, getMcpAuth, getSession, getSettings, saveMcpAuthEntry, saveSession, saveSettings } from '../shared/storage'
import type { McpAuthStore, McpServerConfig, SessionState, Settings, WireMessage } from '../shared/types'

export function App() {
  const [view, setView] = useState<'chat' | 'settings'>('chat')
  const [settings, setSettings] = useState<Settings | null>(null)
  const [session, setSession] = useState<SessionState>({ messages: [], contextTabIds: [] })
  const [tabs, setTabs] = useState<PickerTab[]>([])
  const [streaming, setStreaming] = useState('')
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [mcpStatuses, setMcpStatuses] = useState<McpStatus[]>([])
  const [mcpAuth, setMcpAuth] = useState<McpAuthStore>({})
  const abortRef = useRef<AbortController | null>(null)
  const mcpRef = useRef<McpClient[]>([])
  // 工具回调里读取最新配置，避免 send() 闭包快照陈旧
  const settingsRef = useRef<Settings | null>(null)

  // 工具栏图标徽章：运行中显示「…」，切到别的窗口也能一眼看到任务状态
  const setBadge = (text: string): void => {
    try {
      chrome.action?.setBadgeBackgroundColor?.({ color: '#2563eb' })
      chrome.action?.setBadgeText?.({ text })
    } catch {
      // 徽章仅是状态提示，失败可静默
    }
  }

  const refreshTabs = async (): Promise<void> => {
    const all = await chrome.tabs.query({})
    setTabs(all.filter((t) => t.id != null).map((t) => ({ id: t.id!, title: t.title ?? '', url: t.url ?? '' })))
  }

  async function connectMcp(s: Settings): Promise<void> {
    const clients: McpClient[] = []
    const statuses: McpStatus[] = []
    const auth = await getMcpAuth()
    for (const cfg of s.mcpServers) {
      if (!cfg.url) continue
      // OAuth 模式：带 token 连接（过期自动刷新）；未登录给待登录状态而不是裸 401
      const provider = cfg.auth === 'oauth' ? createOAuthProvider(cfg.name, auth[cfg.name]) : undefined
      if (cfg.auth === 'oauth' && !provider) {
        statuses.push({ name: cfg.name, status: 'needs-login', toolCount: 0, error: '尚未登录' })
        continue
      }
      const client = new McpClient(cfg, provider)
      try {
        await client.connect()
        statuses.push({ name: cfg.name, status: 'connected', toolCount: client.tools.length, error: '' })
      } catch (e) {
        statuses.push({ name: cfg.name, status: 'error', toolCount: 0, error: e instanceof Error ? e.message : String(e) })
      }
      clients.push(client)
    }
    mcpRef.current = clients
    setMcpStatuses(statuses)
  }

  // 设置面板触发：弹 chrome.identity 授权窗口完成 OAuth（发现→注册→PKCE→换 token）
  async function mcpLogin(cfg: McpServerConfig): Promise<void> {
    const existing = (await getMcpAuth())[cfg.name]
    const result = await loginMcpServer(cfg.url, existing)
    await saveMcpAuthEntry(cfg.name, result)
    setMcpAuth(await getMcpAuth())
    // server 已在保存配置里则立即重连，让状态从「待登录」变「已连接」
    const cur = settingsRef.current
    if (cur?.mcpServers.some((c) => c.name === cfg.name && c.auth === 'oauth')) await connectMcp(cur)
  }

  async function mcpLogout(name: string): Promise<void> {
    await clearMcpAuthEntry(name)
    setMcpAuth(await getMcpAuth())
    const cur = settingsRef.current
    if (cur?.mcpServers.some((c) => c.name === name && c.auth === 'oauth')) await connectMcp(cur)
  }

  useEffect(() => {
    void (async () => {
      const [s, sess, auth] = await Promise.all([getSettings(), getSession(), getMcpAuth()])
      settingsRef.current = s
      setSettings(s)
      setMcpAuth(auth)
      // 标签页 ID 重启后不稳定：过滤已不存在的
      const all = await chrome.tabs.query({})
      const validIds = new Set(all.filter((t) => t.id != null).map((t) => t.id!))
      const contextTabIds = sess.contextTabIds.filter((id) => validIds.has(id))
      const active = all.find((t) => t.active && t.windowId === chrome.windows.WINDOW_ID_CURRENT)
      // 首次使用（无历史上下文）默认选当前活动标签页
      let initialContext = contextTabIds
      if (!sess.contextTabIds.length && active?.id != null) initialContext = [active.id]
      setSession({ messages: sess.messages, contextTabIds: initialContext })
      void refreshTabs()
      void connectMcp(s)
    })()
    const onTabChange = (): void => {
      void refreshTabs()
    }
    chrome.tabs.onActivated.addListener(onTabChange)
    chrome.tabs.onUpdated.addListener(onTabChange)
    chrome.tabs.onRemoved.addListener(onTabChange)
    return () => {
      chrome.tabs.onActivated.removeListener(onTabChange)
      chrome.tabs.onUpdated.removeListener(onTabChange)
      chrome.tabs.onRemoved.removeListener(onTabChange)
    }
  }, [])

  // 构建上下文页块：开关决定完整 HTML 还是提取正文；提取失败注入标注块（不静默）
  async function buildPagesSection(s: Settings, contextIds: number[]): Promise<string> {
    const blocks: string[] = []
    for (const id of contextIds) {
      try {
        blocks.push(
          s.contextUseRawHtml
            ? formatPageHtml(await fetchPageHtml(id), '', s.maxPageChars)
            : formatPageContent(await fetchPageContent(id), s.maxPageChars),
        )
      } catch {
        const tab = tabs.find((t) => t.id === id)
        const title = tab?.title ?? `标签页 ${id}`
        const url = tab?.url ?? ''
        blocks.push(
          s.contextUseRawHtml
            ? `<page-html url="${url}">[此页面 HTML 获取失败]</page-html>`
            : `<page>\n# ${title}\nURL: ${url}\n\n[此页面内容提取失败：可能尚未加载完成，或是浏览器内部页面等不支持提取的地址]\n</page>`,
        )
      }
    }
    return blocks.join('\n\n')
  }

  async function persistSession(next: SessionState): Promise<void> {
    setSession(next)
    await saveSession(next)
  }

  async function send(text: string): Promise<void> {
    if (!settings || running) return
    if (!settings.apiKey || !settings.baseUrl) {
      setError('请先在设置中配置 API 端点与密钥')
      setView('settings')
      return
    }
    setError('')
    const history: WireMessage[] = [
      ...session.messages,
      { role: 'user', content: [{ type: 'text', text }] },
    ]
    const acc = [...history] // 已完成消息累积（含多轮 assistant），失败/中断时据此持久化
    setSession((s) => ({ ...s, messages: history }))
    setStreaming('')
    setRunning(true)
    setBadge('…')
    try {
      const validIds = new Set(tabs.map((t) => t.id))
      const contextIds = session.contextTabIds.filter((id) => validIds.has(id))
      // 页面快照：本轮固定（页面内容与截断长度变化从下一轮生效；其余配置走 resolve 热更新）
      const pagesSection = await buildPagesSection(settings, contextIds)
      const system = composeSystem(settings.systemPrompt, pagesSection, settings.allowTabEnumeration, settings.allowBrowserDataAccess)
      const tools = [...builtinTools(settings), ...mcpRef.current.flatMap((c) => c.toolDefs())]
      const ac = new AbortController()
      abortRef.current = ac
      const returned = await runAgentLoop({
        settings,
        system,
        history,
        tools,
        ctx: {
          settings,
          currentTabId: contextIds[0],
          // update_settings 工具回调：持久化+更新 UI；改 MCP 列表后重连
          updateSettings: async (patch) => {
            const cur = settingsRef.current ?? settings
            const next = { ...cur, ...patch }
            settingsRef.current = next
            setSettings(next)
            await saveSettings(next)
            if (patch.mcpServers !== undefined) await connectMcp(next)
            return next
          },
        },
        // 每 hop 热更新：对话中改配置（模型/提示词/MCP）立即生效
        resolve: () => {
          const cur = settingsRef.current ?? settings
          return {
            settings: cur,
            system: composeSystem(cur.systemPrompt, pagesSection, cur.allowTabEnumeration, cur.allowBrowserDataAccess),
            tools: [...builtinTools(cur), ...mcpRef.current.flatMap((c) => c.toolDefs())],
          }
        },
        signal: ac.signal,
        on: {
          textDelta: (t) => setStreaming((s) => s + t),
          assistant: (m) => {
            acc.push(m)
            setStreaming('')
            setSession((s) => ({ ...s, messages: [...acc] }))
          },
        },
      })
      await persistSession({ messages: returned, contextTabIds: contextIds })
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') setError('已停止')
      else setError(e instanceof Error ? e.message : String(e))
      await persistSession({ messages: acc, contextTabIds: session.contextTabIds })
    } finally {
      setRunning(false)
      setStreaming('')
      setBadge('')
      abortRef.current = null
    }
  }

  async function retry(): Promise<void> {
    const last = lastUserQuery(session.messages)
    if (!last) return
    const trimmed = session.messages.slice(0, last.cutoff)
    setSession({ ...session, messages: trimmed })
    await send(last.text)
  }

  function toggleTab(id: number): void {
    const next = session.contextTabIds.includes(id)
      ? session.contextTabIds.filter((x) => x !== id)
      : [...session.contextTabIds, id]
    void persistSession({ ...session, contextTabIds: next })
  }

  async function clearAll(): Promise<void> {
    await clearSession()
    setSession({ messages: [], contextTabIds: [] })
  }

  async function saveAndReconnect(s: Settings): Promise<void> {
    settingsRef.current = s
    setSettings(s)
    await saveSettings(s)
    await connectMcp(s)
    setView('chat')
  }

  if (!settings) return <div style="padding:12px">加载中…</div>

  return (
    <div class="app">
      <header class="topbar">
        <TabPicker tabs={tabs} selected={session.contextTabIds} onToggle={toggleTab} />
        <span class="spacer" />
        <span class="model-tag" title={settings.baseUrl}>
          {settings.model}
        </span>
        <button class="icon-btn ghost" title="设置" onClick={() => setView(view === 'chat' ? 'settings' : 'chat')}>
          <IconSettings />
        </button>
      </header>
      {view === 'chat' ? (
        <Chat
          messages={session.messages}
          streamingText={streaming}
          running={running}
          error={error}
          onSend={(t) => void send(t)}
          onStop={() => abortRef.current?.abort()}
          onRetry={() => void retry()}
          onClear={() => void clearAll()}
        />
      ) : (
        <SettingsView
          settings={settings}
          mcpStatuses={mcpStatuses}
          mcpAuth={mcpAuth}
          onMcpLogin={(cfg) => mcpLogin(cfg)}
          onMcpLogout={(name) => mcpLogout(name)}
          onSave={(s) => void saveAndReconnect(s)}
          onImport={(s) => void saveAndReconnect(s)}
          onBack={() => setView('chat')}
        />
      )}
    </div>
  )
}
