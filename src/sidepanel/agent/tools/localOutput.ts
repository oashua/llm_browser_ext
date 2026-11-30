import type { ToolDef } from '../../../shared/types'

// —— 本地输出工具：把内容送到对话窗口之外 ——

// 文件名安全化：去路径分隔与 Windows 非法字符，空则用默认名
function sanitizeFilename(name: unknown): string {
  const s = typeof name === 'string' ? name.replace(/[\\/:*?"<>|]/g, '_').trim() : ''
  return s || 'llm-sidebar.md'
}

export const downloadTextTool: ToolDef = {
  name: 'download_text',
  description: '把一段文本（如总结、报告、代码）保存为文件并下载。用户说「保存/导出为文件」「下载这份总结」时使用，文件默认为 .md。',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '要保存的完整文本内容' },
      filename: { type: 'string', description: '文件名（不含路径），如 报告.md' },
    },
    required: ['text'],
  },
  execute: async (args) => {
    const text = typeof args.text === 'string' ? args.text : ''
    if (!text.trim()) return { text: 'text 为空，没有可保存的内容', isError: true }
    const filename = sanitizeFilename(args.filename)
    const url = `data:text/markdown;charset=utf-8,${encodeURIComponent(text)}`
    const id = await chrome.downloads.download({ url, filename, saveAs: false })
    return { text: `已开始下载：${filename}（下载 ID ${id}）` }
  },
}

// 通知图标：扩展未打包图标资源，用 1x1 PNG data URL 兜底（Chrome 会缩放显示）
const NOTIFY_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

export const notifyTool: ToolDef = {
  name: 'notify',
  description: '发送一条系统通知（出现在操作系统通知中心）。用于长任务完成提醒，或用户明确要求通知时。内容会显示在锁屏/通知栏，请勿包含敏感信息。',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '通知标题，默认 LLM Sidebar' },
      message: { type: 'string', description: '通知正文' },
    },
    required: ['message'],
  },
  execute: async (args) => {
    const message = typeof args.message === 'string' ? args.message.trim() : ''
    if (!message) return { text: 'message 为空，无法发送通知', isError: true }
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'LLM Sidebar'
    await chrome.notifications.create({ type: 'basic', iconUrl: NOTIFY_ICON, title, message })
    return { text: `已发送系统通知：${title}` }
  },
}

export const speakTool: ToolDef = {
  name: 'speak',
  description: '用浏览器 TTS 朗读一段文本（用户要求「读出来/朗读」时使用）。每次调用会打断上一次朗读。',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '要朗读的文本' },
      lang: { type: 'string', description: 'BCP-47 语言标签，如 zh-CN、en-US（可选）' },
      rate: { type: 'number', description: '语速倍率 0.5–2，默认 1' },
    },
    required: ['text'],
  },
  execute: async (args) => {
    const text = typeof args.text === 'string' ? args.text.trim() : ''
    if (!text) return { text: 'text 为空，没有可朗读的内容', isError: true }
    const rate = typeof args.rate === 'number' ? Math.min(Math.max(args.rate, 0.5), 2) : 1
    const opts: chrome.tts.SpeakOptions = { rate, enqueue: false }
    if (typeof args.lang === 'string' && args.lang.trim()) opts.lang = args.lang.trim()
    await new Promise<void>((resolve) => {
      // speak 本身无 Promise 形态（回调式），包一层并显式等待完成/错误
      chrome.tts.speak(text, opts, () => resolve())
    })
    return { text: `已朗读（${text.length} 字符，语速 ${rate}x）` }
  },
}
