import { useEffect, useRef, useState } from 'preact/hooks'
import { consumePendingSelection } from '../../background/selectionMenu'
import type { ToolResultBlock, WireMessage } from '../../shared/types'
import { IconCheck, IconCopy, IconSend, IconStop, IconTrash } from './icons'
import { renderMarkdown } from './Markdown'
import { ToolTrace, type TraceEntry } from './ToolTrace'
import { traceOutputFromResult } from './traceOutput'

type CopyState = 'idle' | 'ok' | 'fail'

// assistant 气泡 + hover 复制按钮：复制的是原始 markdown（text），
// 而非渲染后的 HTML——页面展示用 renderMarkdown，剪贴板用源文本
function AssistantBubble({ text }: { text: string }) {
  const [copied, setCopied] = useState<CopyState>('idle')
  const timerRef = useRef<number>(0)

  useEffect(() => () => window.clearTimeout(timerRef.current), [])

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      setCopied('ok')
    } catch {
      setCopied('fail')
    }
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setCopied('idle'), 1500)
  }

  return (
    <div class="msg-item">
      <div class="bubble assistant" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
      <button
        class={`copy-btn${copied === 'ok' ? ' copied' : copied === 'fail' ? ' failed' : ''}`}
        title={copied === 'fail' ? '复制失败' : '复制 Markdown'}
        onClick={() => void copy()}
      >
        {copied === 'ok' ? <IconCheck /> : <IconCopy />}
      </button>
    </div>
  )
}

export interface ChatProps {
  messages: WireMessage[]
  streamingText: string
  running: boolean
  error: string
  onSend: (text: string) => void
  onStop: () => void
  onRetry: () => void
  onClear: () => void
}

export function Chat(props: ChatProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // stick-to-bottom：仅当用户本来就在底部附近时才跟随滚动，
  // 上翻查看历史（如点开工具轨迹）时不被流式更新强行拉回底部
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    if (nearBottom) el.scrollTo({ top: el.scrollHeight })
  }, [props.messages.length, props.streamingText])

  // 从消息序列构造视图项：文本气泡 + 工具轨迹
  const toolResults = new Map<string, ToolResultBlock>()
  for (const m of props.messages)
    for (const b of m.content)
      if (b.type === 'tool_result') toolResults.set(b.tool_use_id, b)

  const items: Array<{ kind: 'user' | 'assistant' | 'trace'; text?: string; entry?: TraceEntry }> = []
  for (const m of props.messages) {
    for (const b of m.content) {
      if (b.type === 'text' && b.text.trim())
        items.push({ kind: m.role === 'user' ? 'user' : 'assistant', text: b.text })
      else if (b.type === 'tool_use') {
        const result = toolResults.get(b.id)
        const entry: TraceEntry = {
          id: b.id,
          name: b.name,
          input: b.input,
          output: result ? traceOutputFromResult(result) : undefined,
        }
        items.push({ kind: 'trace', entry })
      }
    }
  }

  // 划词提问注入：面板启动时消费 session 暂存；面板已开时走实时消息。
  // 两路都汇到 fillSelection，以 markdown 引用形式预填输入框，光标置尾待用户补问题。
  function fillSelection(text: string): void {
    const el = inputRef.current
    if (!el) return
    el.value = `> ${text}\n\n`
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }

  useEffect(() => {
    void consumePendingSelection().then((text) => {
      if (text) fillSelection(text)
    })
    const onMsg = (msg: { type?: string; text?: string }): void => {
      if (msg?.type === 'selection' && msg.text) fillSelection(msg.text)
    }
    chrome.runtime.onMessage.addListener(onMsg)
    return () => chrome.runtime.onMessage.removeListener(onMsg)
    // fillSelection 只依赖 ref，挂载时注册一次即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function send(): void {
    const text = inputRef.current?.value.trim()
    if (!text || props.running) return
    if (inputRef.current) inputRef.current.value = ''
    props.onSend(text)
  }

  return (
    <div class="chat">
      <div class="msg-list" ref={listRef}>
        {items.length === 0 && !props.streamingText && <div class="empty">向 AI 提问当前网页内容…</div>}
        {items.map((it, i) =>
          it.kind === 'trace' ? (
            <ToolTrace key={`t${i}`} entry={it.entry!} />
          ) : it.kind === 'assistant' ? (
            <AssistantBubble key={`a${i}`} text={it.text!} />
          ) : (
            <div key={`u${i}`} class="bubble user" dangerouslySetInnerHTML={{ __html: renderMarkdown(it.text!) }} />
          ),
        )}
        {props.streamingText && (
          <div class="bubble assistant" dangerouslySetInnerHTML={{ __html: renderMarkdown(props.streamingText) }} />
        )}
        {props.error && (
          <div class="error-card">
            <div>{props.error}</div>
            <button onClick={() => props.onRetry()}>重试</button>
          </div>
        )}
      </div>
      <div class="input-row">
        <textarea
          ref={inputRef}
          placeholder="询问当前网页…（Enter 发送，Shift+Enter 换行）"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              send()
            }
          }}
        />
        {props.running ? (
          <button class="icon-btn stop" title="停止" onClick={() => props.onStop()}>
            <IconStop />
          </button>
        ) : (
          <button class="icon-btn send" title="发送" onClick={() => send()}>
            <IconSend />
          </button>
        )}
        <button class="icon-btn ghost" title="清空会话" onClick={() => props.onClear()}>
          <IconTrash />
        </button>
      </div>
    </div>
  )
}
