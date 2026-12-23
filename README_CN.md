# Ventrilo Browser Control（简体中文）

**把你本地已登录的 Chrome，安全地连接给任何本地或远程 AI Agent —
100% 开源（Apache-2.0），支持实时监控回放、本地直连与 Cloudflare 免费自托管。**

[English](README.md) · [官网与文档](https://ventrilo.ai/mcp) ·
[自托管指南 (English)](SELF-HOSTING.md) · [工具参考 (English)](docs/TOOLS.md) ·
[商店构建校验](VERIFICATION.md) · [扩展自定义流程](EXTENDING.md) ·
[安全说明](SECURITY.md)

- **npm CLI 与本地运行时：**
  [`@ventrilo-ai/browser-control`](https://www.npmjs.com/package/@ventrilo-ai/browser-control)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

---

## 三种接入方式

本地使用只需在同一台电脑上安装 Chrome 和 Node.js 22.12+，无需注册账号。
AI 服务商可能会收到智能体读取的页面内容。能运行命令的智能体首选 **1a**，
需要 MCP 工具、监控或回放时选 **1b**。远程客户端可选 **方式 2** 自托管或
**方式 3** 官方托管。

### 方式 1a：本地 CLI

1. 运行以下命令。若要自己选择 Chrome 个人资料，请加
   `--no-open`。Linux 用户若使用 Chromium，请先启动一次 Chromium。

   ```bash
   npx -y @ventrilo-ai/browser-control init
   ```

2. 在[本地 CLI 页面](https://mcp.ventrilo.ai/local-cli)按提示安装或使用已有的
   [Chrome 扩展](https://chromewebstore.google.com/detail/lmpoohfhlmpcnkhajlomnblkdaanncip)（1.0.7 及以上）。
   仅在一个 Chrome 个人资料中点击 **Enable Local CLI** 并允许访问。
   以你的系统账号运行的程序都可以控制这个资料。点击标签页中的 **Stop** 可暂停。
3. 看到 **Enabled & connected** 后，在该资料中打开
   [example.com](https://example.com)，对智能体说
   “用 `npx -y @ventrilo-ai/browser-control`
   找到我的 example.com 标签页，用 `see <tab> --mode text`
   读出正文第一句，保持所有标签页原样。”

[CLI 用法及可选技能](skills/ventrilo-browser-control/SKILL.md) ·
[连接故障排查](SELF-HOSTING.md#troubleshooting-local-setup) ·
[移除访问权限](SELF-HOSTING.md#removing-local-access)

### 方式 1b：本地 MCP、Monitor 与回放

使用同一台电脑上的桌面或终端 MCP 客户端。跳过 `init` 和商店版扩展。

1. 运行 `npx -y @ventrilo-ai/browser-control setup`。
2. 在 `chrome://extensions` 打开开发者模式，选择“加载已解压的扩展程序”，
   选择命令输出的文件夹。Mac 上按 **⌘⇧G** 可粘贴路径。
   若从 1a 切换，请停用该资料中的商店版扩展。已安装的 CLI 宿主仍可独立于 MCP 授权控制本地扩展。
3. 在本机配对 Chrome。运行输出的 `start --pair`
   命令并保持运行。要指定其他 Chrome 个人资料，
   请加 `--no-open`，在目标资料中打开链接。
   按提示点击 **Connect this browser**。
4. 如需让服务持续运行、为每次注册单独授权，选 **HTTP**。如需应用自动启动服务，
   选
   **stdio**，使用同一 Ventrilo 目录的客户端共享授权。在同一个 Chrome 资料中点击
   **Connect** 授权应用。
   - **HTTP** 保持终端开启。地址为 `http://127.0.0.1:47821/mcp`。
     使用 Codex 时，在另一个终端运行
     `codex mcp add ventrilo --url http://127.0.0.1:47821/mcp`。
   - **stdio** 运行输出的 Codex
     stdio 命令，或将 JSON 粘贴到客户端的 MCP 配置中。
     退出应用后即可关闭 `start` 终端。下次打开应用即可使用 Ventrilo 或查看回放。

对智能体说“用 Ventrilo 在新标签页打开 example.com，读出正文第一句，只关闭新建的标签页。”
在 [Monitor](http://127.0.0.1:47821/monitor/)
中查看回放。如果 HTTP 服务已停止，去掉
`--pair` 再运行原来的启动命令。

[连接故障排查](SELF-HOSTING.md#troubleshooting-local-mcp) ·
[撤销访问权限](SELF-HOSTING.md#removing-local-access) ·
[更新](README.md#updating)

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

## 核心特性

- **无 `chrome.debugger` 权限、无黄色调试横幅、不抢窗口焦点：**
  通过合成后台 DOM 渲染与受控输入在后台标签页执行，继续正常办公不被打断。
- **真实住宅 IP 与本地登录态：**
  直接复用你日常 Chrome 的会话、2FA 与通行密钥，无需高价住宅代理、无需旅行路由器或 Tailscale 隧道，即可让本机 CLI
  Agent、远程 / VPS Agent 或网页与移动端 MCP 客户端安全操作家里的 Chrome。
- **云端零截图落盘（IndexedDB 本地存储）：** CLI 截图还会保存到
  `~/.ventrilo/captures/`
  或指定位置。Monitor 历史截图和任务文件保存在本机 Chrome
  IndexedDB 中（30 天自动清理，可随时一键清空）；Cloudflare
  Worker 仅转发瞬时字节与任务元数据。
- **实时 Monitor 监控与步骤回放：**
  实时查看 Agent 的每一步截图与说明、按域名拉黑敏感网站、随时点击 **Stop**
  立即中止任务。

---

## 兼容客户端

支持任何兼容 MCP 或 CLI 的本地与远程 AI 客户端：

- **本地 CLI 与 IDE Agent：** Claude
  Code、Antigravity、Codex、Cursor、Windsurf、Cline、OpenCode、Pi 或任何支持命令行 /
  stdio MCP 的本地 Agent
- **远程、网页与移动端客户端：**
  Claude、ChatGPT、OpenClaw、Hermes 或任何支持 OAuth 2.1 HTTP
  MCP 的桌面端、网页端、移动端或 VPS 客户端

---

## 扩展与社区流程

查看 [EXTENDING.md](EXTENDING.md) 与
[examples/flows/](examples/flows/)，用不到 50 行代码编写并分享你自己的浏览器工具与站点工作流。

## 开源协议

基于 [Apache License 2.0](LICENSE) 开源。商标与第三方组件声明见
[NOTICE](NOTICE)。
