import { defineManifest } from '@crxjs/vite-plugin'

export default defineManifest({
  manifest_version: 3,
  name: 'LLM Sidebar',
  version: '0.1.2',
  description: '在侧边栏与 LLM 对话，基于当前网页内容回答',
  action: {},
  side_panel: { default_path: 'src/sidepanel/index.html' },
  background: { service_worker: 'src/background/index.ts', type: 'module' },
  permissions: [
    'sidePanel', 'storage', 'scripting', 'tabs', 'contextMenus', 'clipboardWrite',
    'identity', // MCP OAuth 登录（chrome.identity.launchWebAuthFlow 弹授权窗口）
    'history', 'bookmarks', 'sessions', // 浏览数据（默认关闭，设置开启后才对 agent 可见）
    'declarativeNetRequestWithHostAccess', // 403 Invalid Origin 自愈：移除扩展 Origin 头（Notion hosted MCP，复用已有 host 权限）
    'downloads', 'notifications', 'tts', // 本地输出：存文件/系统通知/朗读
  ],
  host_permissions: ['<all_urls>'],
  // 快捷键触发 action → 侧边栏（setPanelBehavior openPanelOnActionClick）
  commands: {
    _execute_action: { suggested_key: { default: 'Ctrl+Shift+L' }, description: '打开/切换 LLM Sidebar 侧边栏' },
  },
})
