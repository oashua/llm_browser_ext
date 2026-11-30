// —— Anthropic 消息线格式（子集）——
export interface TextBlock {
  type: 'text'
  text: string
}

export interface ImageBlock {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string }
}

export interface ToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: unknown
}

export interface ToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content: string | Array<TextBlock | ImageBlock>
  is_error?: boolean
}

export type ContentBlock = TextBlock | ImageBlock | ToolUseBlock | ToolResultBlock

export interface WireMessage {
  role: 'user' | 'assistant'
  content: ContentBlock[]
}

// —— 工具系统 ——
export interface ToolParam {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

export interface ToolOutput {
  text: string
  images?: ImageBlock[]
  isError?: boolean
}

export interface ToolContext {
  settings: Settings
  currentTabId?: number
  /** 由 App 注入：应用配置补丁（持久化+生效）并返回更新后的完整配置 */
  updateSettings?: (patch: Partial<Settings>) => Promise<Settings>
}

export interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutput>
}

// —— 页面提取 ——
export interface PageImageInfo {
  src: string
  alt: string
  width: number
  height: number
}

export interface PageContent {
  title: string
  url: string
  description: string
  text: string
  images: PageImageInfo[]
}

// —— MCP OAuth 2.0（个人账号授权，如 Notion）——
export interface OAuthRegistration {
  clientId: string
  /** 动态注册返回 secret 时必须随 token 请求携带（RFC 7591） */
  clientSecret?: string
  redirectUri: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
}

export interface OAuthTokens {
  accessToken: string
  refreshToken?: string
  /** 毫秒时间戳；到期由 auth provider 自动刷新 */
  expiresAt?: number
}

export interface OAuthAuthResult {
  registration: OAuthRegistration
  tokens: OAuthTokens
}

/** chrome.storage.local 键 mcpAuth：按 server 名索引的 OAuth 凭证 */
export type McpAuthStore = Record<string, OAuthAuthResult>

// —— 配置与会话 ——
export interface McpServerConfig {
  name: string
  url: string
  headers?: Record<string, string>
  /** OAuth 模式：个人账号授权（RFC 9470/8414 发现 + PKCE），none 时用静态 headers */
  auth?: 'none' | 'oauth'
}

export interface Settings {
  baseUrl: string
  apiKey: string
  model: string
  systemPrompt: string
  mcpServers: McpServerConfig[]
  maxPageChars: number
  /** 允许 agent 枚举/读取未勾选的标签页（list_tabs/read_tab 工具），默认关闭 */
  allowTabEnumeration: boolean
  /** 允许 agent 读取浏览历史/书签/最近关闭的标签页（search_history 等工具），默认关闭 */
  allowBrowserDataAccess: boolean
  /** 上下文注入使用完整 HTML（outerHTML）而非提取正文，默认关闭（省 token） */
  contextUseRawHtml: boolean
}

export interface SessionState {
  messages: WireMessage[]
  contextTabIds: number[]
}
