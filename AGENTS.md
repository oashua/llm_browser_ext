# 读网页，交互回答网页问题的llm

## 项目概述

「LLM Sidebar」是一个 Chrome MV3 扩展（TypeScript + Vite + CRXJS + Preact）：在浏览器侧边栏中建立对话界面，用户可以询问关于当前网页的问题，LLM 根据网页真实内容（正文、图片、甚至完整 DOM）回答。

原 `CLAUDE.md` 要点：

## 主要功能

在 chrome 浏览器中建立一个侧边栏，用户可以对话询问关于当前网页的问题，llm 会根据网页内容进行回答。

## 配置

- 任意模型的端点，模型名和密钥（任意 Anthropic 协议兼容端点，如智谱 GLM、官方 Claude、OpenRouter）
- 任意 mcp（仅远程 streamable HTTP server；支持静态 token 与 OAuth 个人账号两种认证）
- 默认一个 agent 的系统提示词，抄一个官方的（可编辑、可恢复默认）

## 支持功能细节

1. 读取网页内容和图片（结构化正文、截图、页面 img 转 base64；可选完整 HTML 模式）
2. 多标签页上下文：UI 勾选 + agent 工具两条路径，默认上下文是当前网页
3. 对话中修改配置（update_settings 工具；密钥与端点不开放对话修改）
4. 划词提问：右键选中文字直接问侧边栏 LLM

## 常用命令

```bash
npm install        # 安装依赖
npm test           # Vitest 单测（当前 106 个），改代码后必须全绿再 commit
npm run check      # tsc --noEmit 类型检查
npm run build      # 产出 dist/，到 chrome://extensions 开发者模式加载
```

所有命令在仓库根目录执行。

## 项目结构

```
manifest.config.ts          # CRXJS defineManifest（MV3；权限含 history/bookmarks/sessions/downloads/notifications/tts 与 Ctrl+Shift+L 打开快捷键）
vite.config.ts              # preact + crx 插件；vitest 排除 .worktrees/ 防止重复收集
src/
├── background/             # 极薄 service worker：side panel 注册 + 划词右键菜单
├── content/extract.ts      # 被 chrome.scripting.executeScript 注入的页面提取纯函数
├── shared/                 # types / storage / 默认提示词 / SSE 解析 / 截断 / headers 脱敏
└── sidepanel/
    ├── App.tsx             # 主界面：聊天/设置切换、会话持久化、agent 驱动
    ├── components/         # Chat / TabPicker / Settings / ToolTrace / Markdown
    └── agent/              # Agent 运行时（全部跑在 side panel 页面内，无 SW 中转）
        ├── loop.ts         # 主循环：SSE 流式 → tool_use 分发 → tool_result 回传 → 直到 end_turn（上限 20 hops）
        ├── anthropic.ts    # /v1/messages SSE 客户端
        ├── context.ts      # 页面内容 → system 上下文块（<page>…</page>，超长截断）
        ├── tools/          # 内置工具注册表：页面文本/HTML、截图、图片、标签页、设置、浏览数据（开关保护）、打开/关闭标签页/下载/通知/朗读
        └── mcp/            # MCP client（streamable HTTP；工具命名 mcp__<server>__<tool>）
            ├── oauth.ts    # OAuth 2.0 + PKCE：RFC 9470/8414 发现 → RFC 7591 动态注册 → chrome.identity 授权
            └── auth.ts     # McpOAuthProvider：token 自动刷新/轮换/失效清理，写回 storage.local 键 mcpAuth
tests/                      # Vitest 单测（happy-dom），mocks/chrome.ts 模拟扩展 API
docs/superpowers/           # 设计文档与实现计划
```

## 架构关键点

- Agent 循环、API fetch、MCP 全部在 Side Panel 扩展页面内执行；host_permissions `<all_urls>` 豁免 CORS，无需 Service Worker 中转。面板关闭则运行中断。
- 页面读取通过 `chrome.scripting.executeScript` 按需注入，无常驻 content script。
- 工具执行失败不抛异常中断循环，按 Anthropic 规范以 `tool_result is_error: true` 回传。
- 会话与配置存 `chrome.storage.local`（键 `settings` / `session`）；单会话，重启恢复。
- MCP OAuth（个人账号，如 Notion）：设置面板显式点「登录」触发，chrome.identity.launchWebAuthFlow 弹授权窗（redirect 为 chromiumapp.org）；凭证按 server 名存 `chrome.storage.local` 键 `mcpAuth`，与 settings 分离；transport 每请求带 Bearer，401 刷新后重试一次，invalid_grant 清凭证要求重登。静态 token 走 headers 路径不变。
- Notion hosted MCP 2026-08 起拒绝扩展 Origin（403 Invalid Origin，见 notion-mcp-server#343）：transport 收到该错误时用 `chrome.declarativeNetRequest` 会话规则移除发往该 host、由本扩展发起请求的 Origin 头后自动重试（窄规则 initiator 限定 → host 级降级各一次）；权限 `declarativeNetRequestWithHostAccess` 复用已有 `<all_urls>` host 权限，规则浏览器重启即清、按 host 惰性合并。
- 隐私边界模式：高危能力按设置开关注册工具且不可经对话开启——`allowTabEnumeration`（list_tabs/read_tab）、`allowBrowserDataAccess`（search_history/search_bookmarks/list_recently_closed）；下载/通知/TTS/打开新标签页（open_tab，仅 http/https、默认前台，域名自动补 https）/关闭标签页（close_tab，仅限 agent 自己 open_tab 打开的，登记存 storage.session 键 agentOpenedTabs）为用户显式请求型输出工具，不做开关。

## 约定

- 代码注释：关键决策处一行中文注释，其余自解释。
- 提交前 `npm test` 必须全绿；commit message 参照现有历史（`feat:`/`fix:`/`docs:`/`chore:` + 中文描述）。
- 设计与实现文档见 `docs/superpowers/`（specs/ 设计文档、plans/ 分任务实现计划）。
