import type { OAuthAuthResult, OAuthRegistration, OAuthTokens } from '../../../shared/types'
import { clearMcpAuthEntry, saveMcpAuthEntry } from '../../../shared/storage'
import { OAuthError, refreshAccessToken } from './oauth'
import type { McpAuthProvider } from './transport'

// 提前 60s 视为过期，避免边界时刻拿旧 token 打请求
const EXPIRY_SKEW_MS = 60_000

/** 每个 OAuth 模式的 MCP server 一个实例：内存持 token、自动刷新、写回 chrome.storage */
export class McpOAuthProvider implements McpAuthProvider {
  constructor(
    private serverName: string,
    public registration: OAuthRegistration,
    public tokens: OAuthTokens,
  ) {}

  private valid(): boolean {
    return Boolean(this.tokens.accessToken) && (!this.tokens.expiresAt || this.tokens.expiresAt > Date.now() + EXPIRY_SKEW_MS)
  }

  async getAccessToken(): Promise<string | undefined> {
    return this.valid() ? this.tokens.accessToken : this.refresh()
  }

  async refresh(): Promise<string | undefined> {
    if (!this.tokens.refreshToken) return undefined
    try {
      this.tokens = await refreshAccessToken(this.registration, this.tokens.refreshToken)
      await saveMcpAuthEntry(this.serverName, { registration: this.registration, tokens: this.tokens })
      return this.tokens.accessToken
    } catch (e) {
      // invalid_grant：refresh token 已被作废（轮换/撤销），清本地凭证要求重新登录
      if (e instanceof OAuthError && e.oauthError === 'invalid_grant') await clearMcpAuthEntry(this.serverName)
      return undefined
    }
  }
}

/** 从已存凭证构造 provider（OAuth 模式但未登录时返回 undefined，由上层提示登录） */
export function createOAuthProvider(serverName: string, entry?: OAuthAuthResult): McpAuthProvider | undefined {
  return entry ? new McpOAuthProvider(serverName, entry.registration, entry.tokens) : undefined
}
