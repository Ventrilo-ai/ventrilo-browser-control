# Ventrilo Browser Control（简体中文）

**把你本地已登录的 Chrome，安全地连接给任何本地或远程 AI Agent —
100% 开源（Apache-2.0），支持实时监控回放、本地直连与 Cloudflare 免费自托管。**

[English](README.md) · [官网与文档](https://ventrilo.ai/mcp) ·
[自托管指南 (English)](SELF-HOSTING.md) · [工具参考 (English)](docs/TOOLS.md) ·
[商店构建校验](VERIFICATION.md) · [扩展自定义流程](EXTENDING.md) ·
[安全说明](SECURITY.md)

- **npm CLI 与本地运行时：**
  [`@ventrilo-ai/browser-control`](https://www.npmjs.com/package/@ventrilo-ai/browser-control)（需要Node.js
  `>=22.12.0`）

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

---

## 核心特性

- **无 `chrome.debugger` 权限、无黄色调试横幅、不抢窗口焦点：**
  通过合成后台 DOM 渲染与受控输入在后台标签页执行，继续正常办公不被打断。
- **真实住宅 IP 与本地登录态：**
  直接复用你日常 Chrome 的会话、2FA 与通行密钥，无需高价住宅代理、无需旅行路由器或 Tailscale 隧道，即可让本机 CLI
  Agent、远程 / VPS Agent 或网页与移动端 MCP 客户端安全操作家里的 Chrome。
- **云端零截图落盘（IndexedDB 本地存储）：**
  所有历史截图和任务文件仅保存在本机 Chrome
  IndexedDB 中（30 天自动清理，可随时一键清空）；Cloudflare
  Worker 仅转发瞬时字节与任务元数据。
- **实时 Monitor 监控与步骤回放：**
  实时查看 Agent 的每一步截图与说明、按域名拉黑敏感网站、随时点击 **Stop**
  立即中止任务。

---

## 兼容客户端

支持任何兼容 MCP 或 CLI 的本地与远程 AI 客户端：

- **本地 CLI 与 IDE Agent：** Claude
  Code、Codex、Cursor、Windsurf、Cline、OpenCode、Pi 或任何支持命令行 / stdio
  MCP 的本地 Agent
- **远程、网页与移动端客户端：**
  Claude、ChatGPT、OpenClaw、Hermes 或任何支持 OAuth 2.1 HTTP
  MCP 的桌面端、网页端、移动端或 VPS 客户端

---

## 三种接入方式

下方的 npm 命令和安装脚本需在 CLI 发布后使用。发布前可在源码目录中使用 Node.js
24.13.1 和 pnpm 10.33.4，依次运行 `pnpm install --frozen-lockfile` 和
`pnpm build:cli`，再用 `node dist/npm/bin/ventrilo.js` 替换下方的
`npx -y @ventrilo-ai/browser-control`。更新 CLI 后，请重新运行 `init`
并重新加载扩展以启用新版宿主。

### 方式 1：本地零账号直连（Chrome Native Messaging，零 TCP 监听端口）

无需任何账号、无需 OAuth、不监听本地 TCP 端口，可接入本地 CLI 或 IDE Agent：

```bash
# 注册 Chrome Native Messaging 宿主（支持 macOS / Linux / Windows，无需 sudo）
npx -y @ventrilo-ai/browser-control init

```

在需要控制的 Chrome 个人资料中安装或重新加载扩展，打开 `init` 输出的
[本地 CLI 设置页](https://mcp.ventrilo.ai/local-cli)。如果尚未启用，点击
**Enable Local CLI** 并批准 Chrome 权限请求。若弹出扩展确认页，请在该页再次点击
**Enable Local CLI**。以 `--local` 构建的未打包扩展会在安装时请求此权限。

先用 `tabs` 验证连接，再将 `<tab_id>` 替换为返回的标签页 ID。点击标签页中的
**Stop** 可暂停本地控制，之后可在设置页点击 **Resume Local CLI** 恢复。

```bash
npx -y @ventrilo-ai/browser-control tabs
npx -y @ventrilo-ai/browser-control see <tab_id>           # 默认返回图片 + view ID
npx -y @ventrilo-ai/browser-control see <tab_id> --mode text
```

安装轻量级 Agent Skill（启动仅约 ~100 tokens）：

```bash
npx skills add Ventrilo-ai/ventrilo-browser-control
```

如需离线本地 Monitor 与 OAuth Connected Apps（`http://127.0.0.1:47821`）：

```bash
npx -y @ventrilo-ai/browser-control setup
# 在 chrome://extensions（开发者模式）加载未打包目录 ~/.ventrilo/extension
npx -y @ventrilo-ai/browser-control start
npx -y @ventrilo-ai/browser-control pair
```

随后可通过 `npx -y @ventrilo-ai/browser-control mcp-stdio`（Windows 使用
`npx.cmd`）或 `http://127.0.0.1:47821/mcp` 接入任意 MCP 客户端。

### 方式 2：Cloudflare 自托管远程 MCP（零 Firebase、零遥测）

适合连接远程 / VPS Agent，或在网页端与移动端接入任何支持 OAuth
2.1 的 MCP 客户端（源码构建需要 **Node.js `>=24.13.1 <25`** 与 **pnpm
10.33.4**）：

```bash
git clone https://github.com/Ventrilo-ai/ventrilo-browser-control.git
cd ventrilo-browser-control
pnpm install --frozen-lockfile

# 自动生成 256 位 vnt_sk_... 密钥、wrangler.json 与配套未打包 Chrome 扩展
pnpm self-host --origin https://ventrilo-browser-control.<你的子域名>.workers.dev

npx wrangler secret put SELF_HOST_ACCESS_KEY --config dist/self-host/wrangler.json < dist/self-host/access-key
npx wrangler deploy --config dist/self-host/wrangler.json
```

部署后访问 `https://<你的域名>/health` 验证状态，在 `chrome://extensions` 中加载
`dist/self-host/extension/`，打开 `https://<你的域名>/setup`
完成配对，并在 MCP 客户端中添加 `https://<你的域名>/mcp`。详情见
[SELF-HOSTING.md](SELF-HOSTING.md)。

### 方式 3：官方托管云（`https://mcp.ventrilo.ai`）

从 Chrome Web Store 安装 **Ventrilo Browser
Control**（`lmpoohfhlmpcnkhajlomnblkdaanncip`），在任意兼容的网页、移动端、桌面端或 CLI
MCP 客户端中添加 `https://mcp.ventrilo.ai/mcp` 即可一键 OAuth 授权。支持通过
`npx @ventrilo-ai/browser-control verify --live --expected-zip <store.zip>`
校验商店 CRX 包与开源提交逐字节一致（见 [VERIFICATION.md](VERIFICATION.md)）。

---

## 扩展与社区流程

查看 [EXTENDING.md](EXTENDING.md) 与
[examples/flows/](examples/flows/)，用不到 50 行代码编写并分享你自己的浏览器工具与站点工作流。

## 开源协议

基于 [Apache License 2.0](LICENSE) 开源。商标与第三方组件声明见
[NOTICE](NOTICE)。
