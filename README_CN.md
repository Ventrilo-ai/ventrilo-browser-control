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

## 三种接入方式

在 Windows PowerShell 中，请将下文的 `npx` 换成 `npx.cmd`。

### 方式 1a：本地零账号直连（Chrome Native Messaging，零 TCP 监听端口）

需要 **Node.js `>=22.12.0`** 与 **Chrome**。无需账号、无需 OAuth、不监听本地 TCP
端口，既支持全新安装，也可与已安装的 Ventrilo
Cloud 扩展在同一 Chrome 个人资料中并存。以当前用户身份运行的本地程序无需逐个授权即可操作浏览器，建议使用单独的 Chrome 个人资料。

Linux 用户请先启动一次 Chromium，再运行
`init`，以便找到配置目录。如果之前已运行过
`init`，启动 Chromium 后再运行一次即可。

1. **安装本地 Native Messaging 桥接宿主**（macOS / Linux / Windows，无需
   `sudo`）：
   ```bash
   npx -y @ventrilo-ai/browser-control init
   ```
   会自动打开
   `https://mcp.ventrilo.ai/local-cli`（若使用多个 Chrome 个人资料，可加
   `--no-open`
   后在目标资料中打开该页面）。多个资料共享同一个本地桥接通道，请只在一个资料中启用 Local
   CLI，操作前先核对标签页列表。
2. **安装（或复用已有的）Chrome 扩展并开启 Local CLI：**
   在 Chrome Web Store 安装 **Ventrilo Browser
   Control**（`v1.0.7`+）后会自动回到
   Local CLI 页面；点击 **Enable Local CLI**
   并批准 Chrome 权限提示，页面将自动切换为
   **Enabled & connected**。随时可点标签页中的 **Stop** 暂停，并在同一页面点击
   **Resume Local CLI** 恢复。
3. 在该 Chrome 个人资料中打开 [example.com](https://example.com)，运行
   `npx -y @ventrilo-ai/browser-control tabs`，再用返回的标签页编号替换下方的
   `123`。
   ```bash
   npx -y @ventrilo-ai/browser-control see 123 --mode text
   ```
4. 可选安装
   [CLI 技能](skills/ventrilo-browser-control/SKILL.md)。以 Codex 为例，使用
   `--global` 可避免将文件写入当前项目。
   ```bash
   npx skills add Ventrilo-ai/ventrilo-browser-control --skill ventrilo-browser-control --global --agent codex
   ```

使用 `run-steps` 时优先使用唯一的控件名称（`label`）。即使退出码为 0，也要检查
`state` 和
`steps[].input`，核对页面后只继续未完成的步骤。运行 `--help` 可查看示例。
若仅通过 CLI 使用本地解压版扩展，运行 `init` 和
`setup`，再按方式 1b 第 3 步加载扩展。此时无需运行 `start` 和 `pair`。

[连接故障排查](SELF-HOSTING.md#troubleshooting-local-setup) ·
[移除本地访问权限](SELF-HOSTING.md#removing-local-access)

更新 CLI 后，运行 `npx -y @ventrilo-ai/browser-control@latest init` 并在
`chrome://extensions` 中开关一次扩展（或重启 Chrome）即可启用新版宿主。

### 方式 1b：本地 MCP、Monitor 与回放

适用于和 Chrome 在同一台电脑上运行的桌面或终端 MCP 客户端。无需先运行
`init`。网页端 Claude 和 ChatGPT 无法访问此地址。

1. 运行 `npx -y @ventrilo-ai/browser-control setup`，保存输出的配置。
2. 运行 `npx -y @ventrilo-ai/browser-control start`，保持该终端开启。
3. 在 `chrome://extensions`
   中停用同一资料内的商店版，打开开发者模式，加载已解压的扩展程序
   `~/.ventrilo/extension`。在 Mac 的文件夹选择框中按
   **⌘⇧G**，粘贴输出的完整路径并回车。在 Windows 中直接粘贴路径。保留本地桥接宿主时，即使撤销 MCP 客户端的授权，CLI 仍可能直接操作浏览器。若页面提示输入访问密钥，请关闭该标签页，下一步会自动登录。
4. 在另一个终端运行 `npx -y @ventrilo-ai/browser-control pair`。多资料时加
   `--no-open`，在目标资料中打开仅 60 秒有效的一次性链接。在 Monitor 中点击
   **Connect this browser** 并确认。
5. 选择一种连接方式，在已配对的 Chrome 资料中批准授权。

   **HTTP** 适合 Codex、多个客户端或短会话。保持 `start`
   运行，每次注册单独授权。使用 Codex 时，运行
   `codex mcp add ventrilo --url http://127.0.0.1:47821/mcp`。若
   `codex mcp list` 显示 **Unknown**，先确认服务器正在运行。若提示 **Not logged
   in** 或
   **Auth required**，运行 `codex mcp login ventrilo`。

   **stdio** 适合单个长期运行的客户端。复制 `setup`
   输出的固定版本 JSON 配置。配对后，先在运行 `start` 的终端按
   **Ctrl+C**，再启动客户端并留意授权提示。客户端会自动启动服务器，退出时服务器也会停止。重新打开客户端即可查看回放。

6. 请 MCP 客户端列出浏览器和标签页，确认属于目标资料后，再在新标签页打开 example.com、用
   `see_page`
   读出正文第一句、只关闭这个新标签页并结束任务。核对原文后，在 Monitor 中打开已完成的任务并查看回放。`status`
   和 `tabs`
   命令只检测方式 1a。重启后若列表为空，请保持客户端开启，等待 5 秒后重试。若仍为空，再等 25 秒后重试一次。同一 Ventrilo 目录下的 stdio 客户端共享授权，撤销时会同时失效。参见[故障排查](SELF-HOSTING.md#troubleshooting-local-mcp)。

更新本地 MCP 时，停止服务和 stdio 客户端，重新运行 `setup`，在
`chrome://extensions`
中点击扩展的**重新加载**按钮。仅重启 Chrome 可能仍会运行旧代码。更新配置后重新启动服务和客户端。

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
