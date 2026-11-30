// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { installChromeMock } from './mocks/chrome'
import { registerSelectionMenu, consumePendingSelection } from '../src/background/selectionMenu'

function lastClickHandler(): (info: { selectionText?: string; tabId?: number }) => void {
  const calls = (chrome.contextMenus.onClicked.addListener as ReturnType<typeof vi.fn>).mock.calls
  const handler = calls[calls.length - 1]?.[0]
  if (!handler) throw new Error('contextMenus.onClicked 未注册监听')
  return handler
}

beforeEach(() => {
  const store = new Map<string, unknown>()
  const create = vi.fn()
  const open = vi.fn().mockResolvedValue(undefined)
  const sendMessage = vi.fn().mockResolvedValue(undefined)
  const onClickedAdd = vi.fn()
  const onInstalledAdd = vi.fn()
  installChromeMock({
    contextMenus: { create, onClicked: { addListener: onClickedAdd } },
    runtime: { onInstalled: { addListener: onInstalledAdd }, sendMessage },
    sidePanel: { open, setPanelBehavior: vi.fn().mockResolvedValue(undefined) },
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
      session: {
        get: async (key: string) => (store.has(key) ? { [key]: store.get(key) } : {}),
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) store.set(k, v)
        },
        remove: async (key: string) => {
          store.delete(key)
        },
      },
    },
  })
  registerSelectionMenu()
})

describe('registerSelectionMenu', () => {
  it('onInstalled 时创建 selection 上下文菜单', () => {
    const calls = (chrome.runtime.onInstalled.addListener as ReturnType<typeof vi.fn>).mock.calls
    const onInstalled = calls[calls.length - 1]?.[0] as () => void
    onInstalled()
    expect(chrome.contextMenus.create).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ask-llm', contexts: ['selection'] }),
    )
  })
})

describe('划词菜单点击', () => {
  it('有选中文字：暂存 session、打开侧边栏、广播消息', async () => {
    const handler = lastClickHandler()
    handler({ selectionText: '涌现能力', tabId: 3312 })
    await vi.waitFor(() => expect(chrome.sidePanel.open).toHaveBeenCalled())
    expect(chrome.sidePanel.open).toHaveBeenCalledWith({ tabId: 3312 })
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'selection', text: '涌现能力' })
    expect(await consumePendingSelection()).toBe('涌现能力')
  })

  it('无选中文字（非划词入口误触）：什么都不做', async () => {
    const handler = lastClickHandler()
    handler({ tabId: 3312 })
    await new Promise((r) => setTimeout(r, 0))
    expect(chrome.sidePanel.open).not.toHaveBeenCalled()
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled()
    expect(await consumePendingSelection()).toBeNull()
  })

  it('consumePendingSelection 消费后清除，不重复注入', async () => {
    const handler = lastClickHandler()
    handler({ selectionText: '一段文字', tabId: 1 })
    await vi.waitFor(() => expect(chrome.sidePanel.open).toHaveBeenCalled())
    expect(await consumePendingSelection()).toBe('一段文字')
    expect(await consumePendingSelection()).toBeNull()
  })

  it('open 紧跟手势事件同步调用——storage 写入未完成时也必须已发起', async () => {
    // sidePanel.open 要求 user gesture 上下文，任何 await 都会打断它：
    // 模拟 storage.session.set 挂起，断言 open 仍在点击的同步段被调用
    let resolveSet!: () => void
    chrome.storage.session.set = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveSet = r
        }),
    ) as unknown as typeof chrome.storage.session.set
    const handler = lastClickHandler()
    handler({ selectionText: 'x', tabId: 1 })
    expect(chrome.sidePanel.open).toHaveBeenCalledWith({ tabId: 1 })
    resolveSet()
    await new Promise((r) => setTimeout(r, 0))
  })
})
