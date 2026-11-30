/**
 * Notion hosted MCP（https://mcp.notion.com/mcp）自 2026-08 起拒绝浏览器扩展 Origin：
 * 403 {"jsonrpc":"2.0","error":{"code":-32000,"message":"Invalid Origin: <extension-id>"}}。
 * Fetch 规范禁止 JS 覆盖/删除 Origin 头，唯一合法通道是 declarativeNetRequest 会话规则。
 * 首选「限定本扩展为 initiator」的窄规则；若 initiatorDomains 未匹配扩展自身请求则降级 host 级规则。
 * 会话规则浏览器重启即清，按 host 惰性累积合并，无需持久化，也不污染动态规则配额。
 */

const SCOPED_RULE_ID = 8_600_001 // 限定 initiator=本扩展（作用面最窄，优先）
const HOST_WIDE_RULE_ID = 8_600_002 // 仅按 host 匹配（initiatorDomains 不生效时的降级）

export type OriginBypassRule = chrome.declarativeNetRequest.Rule

/** 构造去 Origin 的 DNR 会话规则（纯函数便于测试） */
export function originBypassRule(hosts: string[], ruleId: number, extensionId?: string): OriginBypassRule {
  return {
    id: ruleId,
    priority: 1,
    condition: {
      requestDomains: hosts,
      resourceTypes: ['xmlhttprequest' as chrome.declarativeNetRequest.ResourceType],
      // 只处理本扩展发起的请求，避免影响浏览器里其他页面发往该 host 的请求（Origin 检查是服务端 CSRF 防线）
      ...(extensionId ? { initiatorDomains: [extensionId] } : {}),
    },
    action: {
      type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
      requestHeaders: [{ header: 'Origin', operation: 'remove' as chrome.declarativeNetRequest.HeaderOperation }],
    },
  }
}

/** 从 URL 列表提取去重 hostname；无效 URL 忽略（连接错误由 transport 层报） */
export function mcpHostnames(urls: string[]): string[] {
  const hosts = new Set<string>()
  for (const u of urls) {
    try {
      hosts.add(new URL(u).hostname)
    } catch {
      // 忽略非法 URL
    }
  }
  return [...hosts]
}

function dnrApi(): typeof chrome.declarativeNetRequest | undefined {
  return (globalThis as { chrome?: typeof chrome }).chrome?.declarativeNetRequest
}

/**
 * 安装/合并会话规则；返回是否成功（无 API、无权限或规则被拒时 false，调用方保留原始错误）。
 * hostWide=false 用窄规则（合并窄规则 host），true 用降级规则（合并降级规则 host）。
 */
export async function installOriginBypass(
  urls: string[],
  opts: { hostWide?: boolean } = {},
): Promise<boolean> {
  const api = dnrApi()
  if (!api?.updateSessionRules) return false
  const hosts = mcpHostnames(urls)
  if (!hosts.length) return false
  const ruleId = opts.hostWide ? HOST_WIDE_RULE_ID : SCOPED_RULE_ID
  try {
    // 读取既有同类规则并合并 host：多个 MCP server 各失败一次即可累积，避免来回覆盖
    let existing: string[] = []
    if (api.getSessionRules) {
      const rules = (await api.getSessionRules()) as OriginBypassRule[]
      existing = rules?.find((r) => r.id === ruleId)?.condition?.requestDomains ?? []
    }
    const merged = [...new Set([...existing, ...hosts])]
    const extensionId = (globalThis as { chrome?: typeof chrome }).chrome?.runtime?.id
    await api.updateSessionRules({
      removeRuleIds: [ruleId],
      // hostWide 降级时不再限定 initiator，这正是降级的含义
      addRules: [originBypassRule(merged, ruleId, opts.hostWide ? undefined : extensionId)],
    })
    return true
  } catch {
    // 权限缺失 / 规则校验失败等：交由调用方用原始 403 信息报错
    return false
  }
}
