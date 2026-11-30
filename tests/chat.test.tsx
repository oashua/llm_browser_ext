// @vitest-environment happy-dom
import { render } from 'preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat } from '../src/sidepanel/components/Chat'
import { installChromeMock } from './mocks/chrome'
import type { WireMessage } from '../src/shared/types'

const MESSAGES: WireMessage[] = [
  { role: 'user', content: [{ type: 'text', text: '这页讲了什么？' }] },
  { role: 'assistant', content: [{ type: 'text', text: '长回答 '.repeat(200) }] },
]

const PROPS = {
  messages: MESSAGES,
  streamingText: '',
  running: false,
  error: '',
  onSend: () => {},
  onStop: () => {},
  onRetry: () => {},
  onClear: () => {},
}

let container: HTMLDivElement

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  // Chat 挂载即访问 chrome.runtime/storage（划词注入），提供空实现；
  // 划词组测试内会再 installChromeMock 覆盖为带暂存数据的版本
  const session = new Map<string, unknown>()
  installChromeMock({
    runtime: { onMessage: { addListener: vi.fn(), removeListener: vi.fn() } },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: {
        get: async (key: string) => (session.has(key) ? { [key]: session.get(key) } : {}),
        set: async () => {},
        remove: async (key: string) => {
          session.delete(key)
        },
      },
    },
  })
})
afterEach(() => container.remove())

async function setupList(): Promise<{ el: HTMLDivElement; scrollTo: ReturnType<typeof vi.fn> }> {
  render(<Chat {...PROPS} />, container)
  const el = container.querySelector('.msg-list') as HTMLDivElement
  expect(el).toBeTruthy()
  // happy-dom 无布局：覆写尺寸属性并捕获滚动调用
  const scrollTo = vi.fn()
  Object.defineProperty(el, 'scrollHeight', { value: 2000, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true })
  el.scrollTo = scrollTo as unknown as typeof el.scrollTo
  return { el, scrollTo }
}

async function flushEffects(): Promise<void> {
  // preact useEffect 调度在 happy-dom 下用宏任务等待最稳
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setTimeout(r, 0))
}

describe('Chat 自动滚动（stick-to-bottom）', () => {
  it('用户位于底部附近时，流式更新仍自动滚到底', async () => {
    const { el, scrollTo } = await setupList()
    el.scrollTop = 1400 // 2000 - 600 - 1400 = 0，贴底
    render(<Chat {...PROPS} streamingText="正在回答…" />, container)
    await flushEffects()
    expect(scrollTo).toHaveBeenCalled()
  })

  it('用户上翻查看历史时，流式更新不得强制拉回底部', async () => {
    const { el, scrollTo } = await setupList()
    el.scrollTop = 200 // 离底 1200px，明显在上方查看
    render(<Chat {...PROPS} streamingText="正在回答…" />, container)
    await flushEffects()
    expect(scrollTo).not.toHaveBeenCalled()
  })
})

describe('Chat 划词提问注入', () => {
  function messageListeners(): Array<(msg: { type: string; text?: string }) => void> {
    return (chrome.runtime.onMessage.addListener as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0],
    )
  }

  it('面板启动时消费 session 暂存的选中文字，以引用形式填入输入框并聚焦', async () => {
    const session = new Map([['pendingSelection', '涌现能力']])
    installChromeMock({
      runtime: { onMessage: { addListener: vi.fn(), removeListener: vi.fn() } },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        session: {
          get: async (key: string) => (session.has(key) ? { [key]: session.get(key) } : {}),
          set: async () => {},
          remove: async (key: string) => {
            session.delete(key)
          },
        },
      },
    })
    render(<Chat {...PROPS} />, container)
    await flushEffects()
    const input = container.querySelector('textarea') as HTMLTextAreaElement
    expect(input.value).toBe('> 涌现能力\n\n')
    expect(input.selectionStart).toBe(input.value.length)
  })

  it('面板已打开时，实时消息同样注入输入框', async () => {
    const session = new Map()
    const addListener = vi.fn()
    installChromeMock({
      runtime: { onMessage: { addListener, removeListener: vi.fn() } },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        session: {
          get: async (key: string) => (session.has(key) ? { [key]: session.get(key) } : {}),
          set: async () => {},
          remove: async (key: string) => {
            session.delete(key)
          },
        },
      },
    })
    render(<Chat {...PROPS} />, container)
    await flushEffects()
    const input = container.querySelector('textarea') as HTMLTextAreaElement
    input.value = ''
    for (const l of messageListeners()) l({ type: 'selection', text: '一段术语' })
    await flushEffects()
    expect(input.value).toBe('> 一段术语\n\n')
  })
})

describe('Chat 复制模型回复（Markdown 源文本）', () => {
  const MD = '**加粗** 与列表：\n\n- 项一\n- 项二\n'

  it('assistant 气泡带复制按钮，点击复制原始 markdown 而非渲染 HTML', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const messages: WireMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '总结一下' }] },
      { role: 'assistant', content: [{ type: 'text', text: MD }] },
    ]
    render(<Chat {...PROPS} messages={messages} />, container)
    await flushEffects()

    // 页面展示的确实是渲染后的 HTML
    const bubble = container.querySelector('.bubble.assistant') as HTMLElement
    expect(bubble.innerHTML).toContain('<strong>')

    const btn = container.querySelector('.copy-btn') as HTMLButtonElement
    expect(btn).toBeTruthy()
    btn.click()
    await flushEffects()
    // 剪贴板收到的是 markdown 源文本
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith(MD)
  })

  it('复制失败时按钮进入失败态且不写入剪贴板', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<Chat {...PROPS} />, container)
    await flushEffects()

    const btn = container.querySelector('.copy-btn') as HTMLButtonElement
    btn.click()
    await flushEffects()
    expect(btn.className).toContain('failed')
  })

  it('用户气泡与流式中的气泡不带复制按钮', async () => {
    const messages: WireMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
    render(<Chat {...PROPS} messages={messages} streamingText="生成中…" />, container)
    await flushEffects()
    expect(container.querySelector('.copy-btn')).toBeNull()
  })
})
