# Fingo Code

Pi 内核的桌面编程工具，暖黑 + 黄铜琥珀、Codex 式布局（窄图标栏 + 侧边栏 + 居中空状态 + 悬浮输入卡），中文界面，省 token。

![JavaScript](https://img.shields.io/badge/JavaScript-ES2022-F7DF1E?style=flat-square&logo=javascript&logoColor=black) ![Electron](https://img.shields.io/badge/Electron-39-47848F?style=flat-square&logo=electron&logoColor=white) ![Pi](https://img.shields.io/badge/Pi-kernel-cda45e?style=flat-square) ![Windows](https://img.shields.io/badge/Windows-x64-0078D6?style=flat-square&logo=windows&logoColor=white) [![release](https://img.shields.io/badge/release-v0.2.7-cda45e?style=flat-square)](https://github.com/cfg666666/Fingo-code/releases/tag/v0.2.7) ![license](https://img.shields.io/badge/license-MIT-green?style=flat-square) [![CI](https://github.com/cfg666666/Fingo-code/actions/workflows/build.yml/badge.svg)](https://github.com/cfg666666/Fingo-code/actions/workflows/build.yml)

![主界面](docs/screenshots/main.svg)

![设置](docs/screenshots/settings.svg)

![插件](docs/screenshots/plugins.svg)

## 功能

- 自定义顶栏（无系统标题栏）：应用菜单、侧边栏/文件栏开关、最小化/最大化/关闭与软件融为一体，顶栏可拖动、双击最大化
- 会话列表/历史：新对话、切换、删除，本地持久化（Pi session 文件），重启自动恢复上次会话
- 项目文件夹 + 文件树侧边栏（点文件把路径放进输入框）
- 模型选择器（Cloudflare 免费模型预设，可热切换）+ 思考强度 + 设置持久化
- 权限模式三档（对齐 Codex）：请求批准（改文件/跑命令前弹确认卡）/ 项目内自动（仅项目文件夹内可改动，文件夹外和命令先问）/ 完全权限（直接执行），输入框左下角点击切换
- 主题编辑器：左侧栏底部调色盘，6 个预设（暖黑黄铜默认）+ 自定义强调色/背景色，液态玻璃毛玻璃界面，立即生效并保存
- 工具调用卡片（可折叠）、edit/write 的 diff 视图（+/- 行）
- Markdown 渲染 + 代码高亮 + 复制按钮
- Token 用量与上下文占比（状态栏：模型 / 项目 / tokens）
- 斜杠命令：`/new` `/clear` `/model` `/compact` `/folder` `/settings` `/help`（含 Pi 扩展命令）
- 快捷键：Ctrl+N 新对话、Ctrl+B 侧边栏、Ctrl+, 设置、Esc 停止、Enter 发送（工作中发送 = 转向）
- 停止 / 重新生成
- 插件管理页（顶栏「插件」）：扩展/技能/包三页签，列表、启用/停用、删除、查看 SKILL.md 或扩展源码；从本地文件夹/文件安装（技能目录、扩展文件、Pi 包目录），或填 `npm:包名` / `git:github.com/用户/仓库` 在线安装。走 Pi 原生路径（agent-dir/extensions、agent-dir/skills、settings.json packages），项目 `.pi/` 下的也会列出

## Windows 运行

打包版 zip 解压双击 `Fingo Code.exe` 即可，不用装 Node（Electron 自带）。未签名，SmartScreen 拦时点「更多信息 → 仍要运行」。

源码运行需 Node.js 22.19 以上：

```
npm install
npm start
```

打开后点「设置」填 OpenAI 兼容接口，再选项目文件夹，直接说要改什么。

免费推荐 Cloudflare Workers AI（每天免费额度）：

- Base URL：`https://api.cloudflare.com/client/v4/accounts/你的账号ID/ai/v1`
- 模型：`@cf/openai/gpt-oss-120b`
- API Key：你的 Cloudflare API Token（只存在本机 userData，不上传）
- v0.2.1 起：Base URL 是 `api.cloudflare.com` 时自动带上 Workers AI 的 compat 修正（工具调用轮次的空 content 等），不用手动配

本地模型也行：LM Studio / Ollama 的 OpenAI 兼容地址（如 `http://localhost:1234/v1`）。

## 打包

```
npm run check      # 语法 + Pi RPC 冒烟测试
npm run dist:win   # Windows zip，产物在 dist/
```

## 原理

Electron 主进程以 RPC 模式（JSONL）拉起 `@earendil-works/pi-coding-agent`，`--offline` + `enableAnalytics:false`，不发遥测。会话存本机 userData/sessions，模型配置写本机 pi-agent/models.json，权限确认由内置 Pi 扩展 `fingo-permission.js` 在 tool_call 时拦截 bash/write/edit。

注意：Pi 需要 Node ≥22.19，应用始终用 Electron 自带 Node（`ELECTRON_RUN_AS_NODE`），不要降 Electron 版本（33 自带 Node 20 会崩）。

## 已知限制

- 「完全权限」模式下工具直接执行，注意选对项目文件夹；「项目内自动」只自动放行项目文件夹内的文件改动，命令仍会先问。
- Windows 真机未测（Linux 云电脑开发；RPC、会话、扩展加载与窗口截图已在云端验证）。
