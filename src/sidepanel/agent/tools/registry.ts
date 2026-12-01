import type { Settings, ToolContext, ToolDef, ToolOutput } from '../../../shared/types'
import { listRecentlyClosedTool, searchBookmarksTool, searchHistoryTool } from './browserData'
import { imagesTool } from './images'
import { downloadTextTool, notifyTool, speakTool } from './localOutput'
import { pageContentTool, pageHtmlTool, readTabTool } from './pageContent'
import { screenshotTool } from './screenshot'
import { getSettingsTool, updateSettingsTool } from './settings'
import { closeTabTool, listTabsTool, openTabTool } from './tabs'

// 浏览数据工具仅在设置开启 allowBrowserDataAccess 时注册（默认关闭，隐私边界）
export function builtinTools(s?: Pick<Settings, 'allowTabEnumeration' | 'allowBrowserDataAccess'>): ToolDef[] {
  const tools = [
    pageContentTool, pageHtmlTool, screenshotTool, imagesTool,
    getSettingsTool, updateSettingsTool,
    openTabTool, // 打开新标签页：输出型动作（用户显式请求、结果可见），不随枚举开关
    closeTabTool, // 关闭标签页：仅限 agent 自己 open_tab 打开的（撤销自己的动作），不随开关
    downloadTextTool, notifyTool, speakTool,
  ]
  if (s?.allowTabEnumeration) tools.push(listTabsTool, readTabTool)
  if (s?.allowBrowserDataAccess) tools.push(searchHistoryTool, searchBookmarksTool, listRecentlyClosedTool)
  return tools
}

// 在内置 + MCP 工具列表中查找并执行；未知工具与执行异常统一返回错误输出而非抛出
export async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  tools: ToolDef[],
): Promise<ToolOutput> {
  const tool = builtinTools(ctx.settings).find((t) => t.name === name) ?? tools.find((t) => t.name === name)
  if (!tool) return { text: `未知工具: ${name}`, isError: true }
  try {
    return await tool.execute(args, ctx)
  } catch (e) {
    return { text: e instanceof Error ? e.message : String(e), isError: true }
  }
}
