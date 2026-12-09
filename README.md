# Chat Quick Open / 会话文件直开

Make inline file paths, folders, `~/` paths, relative paths, bare filenames, and links directly clickable inside **Codex Desktop** and **CH Web** conversations.

在 **Codex Desktop** 与 **CH Web** 会话中，把消息里的绝对路径、文件夹、`~/` 路径、相对路径、纯文件名和链接变为可直接点击打开的入口，支持对话内大图灯箱、悬停缩略图、macOS Quick Look 与 Finder 定位。

---

## 效果预览 / Preview

| 行内直开与悬停缩略图（Light） | 对话内图片灯箱画廊（Lightbox） | 深色模式右键菜单与安全盾牌（Dark） |
| :---: | :---: | :---: |
| ![Inline path links and hover preview](./assets/screenshot-hover.png) | ![In-window image lightbox gallery](./assets/screenshot-lightbox.png) | ![Dark mode context menu and executable guard](./assets/screenshot-menu.png) |

## 核心功能 / Features

- **上下文锚点解析（Context-aware path resolution）**：结合前文路径锚点、锚点父目录、重叠目录段、当前 Thread 工作目录与可选兜底目录逐层探测，并通过本机真实 `fs.stat` 校验存在性，不会误伤 `#FFFFFF` 颜色值、版本号或普通代码片段。
- **对话内图片灯箱（In-window image lightbox）**：点击任意图片路径即可在当前窗口查看大图，支持 `←` / `→` 按页面顺序翻看同条消息中的所有图片、点击缩放与 `Esc` 关闭；悬停时显示轻量缩略图卡片并自动抑制宿主重复提示气泡。
- **快捷操作与右键菜单（Shortcuts & context menu）**：
  - **左键点击**：图片默认灯箱预览；代码/文本文件支持在 Cursor / VS Code 中打开并跳转 `:line:col`；目录与普通文件用系统默认方式打开。
  - **`⌘ + 点击`（Win/Linux 为 `Ctrl`）**：在 Finder / 文件管理器中定位。
  - **`⌥ + 点击`（macOS）**：触发 Quick Look 快速查看。
  - **右键点击**：打开完整操作菜单（打开、编辑器查看、Quick Look、Finder 定位、复制路径/链接）。
- **原生体验兼容（Zero React DOM mutation）**：仅通过 CodexHost `api.dom.mark` 属性标记与独立浮层渲染，不修改 React 子节点；保留原生文件芯片左键能力与划词复制。

## 安装方式 / Installation

1. **通过插件市场 / GitHub 仓库安装（推荐）**：在 CodexHost 插件中心搜索 **会话文件直开 (Chat Quick Open)**，或在「导入插件」中直接填入仓库地址：
   ```text
   https://github.com/aabiberyi-prog/codexhost-chat-quick-open
   ```
2. **通过 Release ZIP 安装**：从 [Releases](https://github.com/aabiberyi-prog/codexhost-chat-quick-open/releases) 下载 `chat-quick-open-<version>.zip`，在 CodexHost 插件中心导入即可。

## 安全与隐私边界 / Security & Privacy

- **零网络请求与零凭据访问**：插件不调用 `fetch` / `XMLHttpRequest` / `WebSocket`，不劫持官方 API，也不读取任何账号凭据文件。
- **远端会话默认关闭（Fail-closed）**：在远端 SSH 会话或未知上下文中默认关闭本地文件解析与打开；非本机浏览器访问 CH Web 时，网页链接在浏览器本端打开，本地文件仅保留灯箱预览与路径复制。
- **可执行目标防误触保护**：默认拦截脚本、可执行二进制（Mach-O / ELF / PE）、指向可执行文件的符号链接以及 `.app` / `.pkg` / `.dmg` / `.service` / `.scptd` 目录包，改为在 Finder 定位或以编辑器只读查看，不直接执行。
- **严格子进程限制**：后端仅在 [src/backend/opener.mjs](./src/backend/opener.mjs) 中以 `shell: false`、`detached: true` 调用系统固定打开程序（macOS `/usr/bin/open`、`/usr/bin/qlmanage`、`/usr/bin/sips`、Cursor/VS Code；Windows `explorer.exe`/`rundll32.exe`；Linux `xdg-open`），所有 RPC 均受硬超时与挂载熔断保护。

## 本地开发与构建 / Development

Requires Node.js >= 22 and `esbuild`.

```bash
npm install
npm run build
npm test
```

Build outputs:
- Unpacked bundle: `dist/`
- Release archive: `release/chat-quick-open-<version>.zip`

## License

[MIT](./LICENSE)
