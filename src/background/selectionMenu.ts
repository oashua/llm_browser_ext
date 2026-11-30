// 划词提问：右键菜单 → 暂存选中文字 → 打开侧边栏 → 侧边栏拉取/接收并填入输入框。
// 竞态说明：sidePanel.open 是异步的，面板可能尚未加载、runtime.sendMessage 无人接收，
// 因此以 storage.session 的 pending 为准（面板启动时消费），sendMessage 仅作已打开面板的即时通道。

const PENDING_SELECTION_KEY = 'pendingSelection'

export interface MenuClickInfo {
  selectionText?: string
  tabId?: number
}

// 注册菜单与点击处理（background 入口调用一次）
export function registerSelectionMenu(): void {
  chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({
      id: 'ask-llm',
      title: '向 LLM 提问「%s」',
      contexts: ['selection'],
    })
  })
  chrome.contextMenus.onClicked.addListener((info) => void handleMenuClick(info))
}

async function handleMenuClick(info: MenuClickInfo): Promise<void> {
  const text = info.selectionText?.trim()
  if (!text) return
  // sidePanel.open 必须紧跟手势事件同步调用：任何 await 都会打断 user gesture 上下文，
  // 导致「may only be called in response to a user interaction」而唤不起面板
  if (info.tabId != null)
    void chrome.sidePanel.open({ tabId: info.tabId }).catch((e) => console.error('sidePanel.open 失败', e))
  await chrome.storage.session.set({ [PENDING_SELECTION_KEY]: text })
  // 面板未开时 sendMessage 无人接收会 reject，忽略即可（以 session 暂存为准）
  chrome.runtime.sendMessage({ type: 'selection', text }).catch(() => {})
}

// 侧边栏启动时消费暂存的选中文字（读取即清除，避免重复注入）
export async function consumePendingSelection(): Promise<string | null> {
  const { [PENDING_SELECTION_KEY]: text } = (await chrome.storage.session.get(
    PENDING_SELECTION_KEY,
  )) as { [PENDING_SELECTION_KEY]?: string }
  if (typeof text !== 'string' || !text) return null
  await chrome.storage.session.remove(PENDING_SELECTION_KEY)
  return text
}
