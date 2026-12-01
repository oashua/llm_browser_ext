// 简易内存版 chrome.storage.local/session + 各任务自行扩展的 chrome API 注入点
export function installChromeMock(overrides: Record<string, unknown> = {}): Map<string, unknown> {
  const store = new Map<string, unknown>()
  const sessionStore = new Map<string, unknown>()
  const sessionRules = new Map<number, unknown>()
  const chromeMock = {
    storage: {
      local: {
        get: async (key: string) => (store.has(key) ? { [key]: store.get(key) } : {}),
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) store.set(k, v)
        },
        remove: async (key: string) => {
          store.delete(key)
        },
      },
      // session 存储：open_tab/close_tab 登记自开标签页用（浏览器会话级）
      session: {
        get: async (key: string) => (sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {}),
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) sessionStore.set(k, v)
        },
      },
    },
    runtime: { id: 'ext-test-id' },
    // DNR 会话规则内存实现：供 403 Invalid Origin 自愈测试断言规则形状与安装次数
    declarativeNetRequest: {
      getSessionRules: async () => [...sessionRules.values()],
      updateSessionRules: async (opts: { removeRuleIds?: number[]; addRules?: unknown[] }) => {
        for (const id of opts.removeRuleIds ?? []) sessionRules.delete(id)
        for (const r of opts.addRules ?? []) sessionRules.set((r as { id: number }).id, r)
      },
    },
    ...overrides,
  }
  ;(globalThis as Record<string, unknown>).chrome = chromeMock
  return store
}
