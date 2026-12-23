# Self-Hosting Ventrilo Browser Control

Run your own private remote MCP relay + Monitor on **Cloudflare Workers** (zero
Ventrilo account, zero Firebase, zero analytics) — or run the relay, Monitor and
Replay locally. Your AI client and the websites you visit may still use external
services.

> [!NOTE] **Support boundary:** Self-hosting is officially structured around
> **one blessed target: Cloudflare Workers** (`AccountBridge` SQLite Durable
> Objects + `OAUTH_KV`). Hobby self-hosting is **community-supported via GitHub
> Discussions**; please include the JSON output of `GET /health` when asking for
> help.

---

## Option A: Self-Host on Cloudflare Workers (Zero Firebase)

### 1. Generate Your Deployment & Matching Extension

Clone the repository and generate your self-hosted Worker config, access key,
and matching unpacked Chrome extension in one command (requires **Node.js
`>=24.13.1 <25`** and **pnpm 10.33.4**):

```bash
git clone https://github.com/Ventrilo-ai/ventrilo-browser-control.git
cd ventrilo-browser-control
pnpm install --frozen-lockfile

# Replace with your *.workers.dev URL or custom HTTPS domain:
pnpm self-host --origin https://ventrilo-browser-control.<your-subdomain>.workers.dev
```

`pnpm self-host` generates:

1. A canonical 256-bit `vnt_sk_...` access key in `dist/self-host/access-key`
   (`0600`).
2. A deployable `dist/self-host/wrangler.json` (`AUTH_MODE="access-key"`,
   `POSTHOG_PROJECT_TOKEN=""`, `AccountBridge` DO SQLite only, no
   `FeedbackInbox`).
3. A matching unpacked Chrome extension in `dist/self-host/extension/` signed
   with the public `communityKey` (`coiphmhkoikcbpjlficfbikdfhdaijeb`) so it
   cleanly coexists alongside the Chrome Web Store extension.
4. When `--origin` uses a custom domain (not `*.workers.dev`), `workers_dev` is
   set to `false` and the Worker enforces exact `Host` / `MCP_ORIGIN` matching
   on all public routes. Observability defaults to `{ "enabled": false }`; pass
   `--observability` when you want Workers logs/traces enabled in production.
   For `--auth-mode firebase`, a `bridge-routing-secret` file (`0600`) is also
   generated to set via `npx wrangler secret put BRIDGE_ROUTING_SECRET`
   (single-owner `access-key` deployments derive the routing key automatically
   from `SELF_HOST_ACCESS_KEY`; set optional `BRIDGE_ROUTING_SECRET_PREVIOUS`
   during key rotation to keep in-flight links valid while rolling over).

### 2. Set Your Access Key Secret & Deploy

```bash
npx wrangler secret put SELF_HOST_ACCESS_KEY --config dist/self-host/wrangler.json < dist/self-host/access-key
npx wrangler deploy --config dist/self-host/wrangler.json
```

### 3. Verify Health & Load the Extension

1. Check `https://<your-host>/health` — confirm `"status": "ok"`,
   `"authMode": "access-key"`, and `"analytics": "disabled"`.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load
   unpacked**, and select `dist/self-host/extension/`.
3. Open `https://<your-host>/setup`, sign in with your `vnt_sk_...` key, connect
   Chrome, and connect your AI apps via standard OAuth 2.1 at
   `https://<your-host>/mcp`.

### Rotating Your Access Key (Emergency Revocation)

```bash
pnpm self-host --origin https://<your-host> --rotate-key
npx wrangler secret put SELF_HOST_ACCESS_KEY --config dist/self-host/wrangler.json < dist/self-host/access-key
npx wrangler deploy --config dist/self-host/wrangler.json
```

Rotating `SELF_HOST_ACCESS_KEY` **invalidates** (once Cloudflare finishes
propagating the updated secret, typically within ~30–60 seconds):

- Every active `BrowserSession` cookie
- Every active `/mcp` OAuth access token and refresh token
- Every open browser extension WebSocket and Monitor viewer WebSocket in
  `AccountBridge`

### Upgrading Server + Extension Together

Pull the target release tag, re-run
`pnpm self-host --origin https://<your-host>` (your existing `access-key` is
preserved unless `--rotate-key` is passed), redeploy with
`wrangler deploy --config dist/self-host/wrangler.json`, and click **Reload** on
the unpacked extension in `chrome://extensions`.

---

## Option B: Local Loopback Server (`http://127.0.0.1:47821`)

Start with [Local MCP](README.md#1b-local-mcp) or
[Local CLI](README.md#1a-local-cli). If PowerShell blocks `npx.ps1`, use
`npx.cmd`.

### Alternative installers

These run only `setup` for Local MCP using a pinned npm release. Load the
printed folder in Chrome, then follow the printed commands.

```bash
# macOS or Linux
curl -fsSL https://raw.githubusercontent.com/Ventrilo-ai/ventrilo-browser-control/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/Ventrilo-ai/ventrilo-browser-control/main/install.ps1 | iex
```

### Troubleshooting local setup

- **Local CLI disconnected.** Check that the Store extension is on in
  `chrome://extensions`. Open [Local CLI](https://mcp.ventrilo.ai/local-cli) in
  that profile and choose **Enable Local CLI** or **Resume Local CLI**. Offline,
  paste `chrome-extension://lmpoohfhlmpcnkhajlomnblkdaanncip/local-cli.html`
  into Chrome.
- **Host missing or outdated.** On Linux, open Chromium once if you use it. Run
  `npx -y @ventrilo-ai/browser-control@latest init` as the same desktop user,
  restart Chrome and retry `tabs`.
- **Wrong tabs.** Disable Local CLI in other profiles. `--no-open` skips opening
  the setup page. Profiles still share the bridge. Check `tabs` again after a
  restart because tab IDs can change.
- **Bridge access denied (`EPERM` or `EACCES`).** If `tabs` works in your
  terminal, check whether the assistant's sandbox or OS blocks the local socket.

### Troubleshooting local MCP

- **Server offline.** Check [server health](http://127.0.0.1:47821/health). Keep
  `start` running for HTTP. It occupies that terminal, so run Codex commands in
  another shell. With stdio, close the `start` terminal after quitting the app.
  Next time, the app starts its own server. Keep it open for Replay.
- **Port 47821 busy.** Reuse a server only if it belongs to this Ventrilo home.
  Check for a running client or VM port forward. A healthy response alone cannot
  identify the listener.
- **Wrong profile or expired link.** Use `start --pair --no-open` on first
  launch. With the server running, use `pair --no-open` for a fresh link. Open
  it in the profile with the unpacked extension within 60 seconds.
- **No browser listed.** Keep the client open while Chrome reconnects. Open
  [Monitor](http://127.0.0.1:47821/monitor/) in the paired profile and choose
  **Connect this browser** or **Reconnect**. If signed out, run `pair` again.
- **Codex HTTP.** For **Unknown** in `codex mcp list` or **OAuth metadata
  discovery failed**, check server health. If tools are missing, reopen Codex
  with the server running. For **Not logged in** or **Auth required**, run
  `codex mcp login ventrilo` even if the list still shows **OAuth**.
- **Missing or expired approval.** Log in from the client or request a tool.
  Approve browser and app access in the paired profile. If approval times out,
  restart the client for a fresh link. For stdio, check stderr for the link and
  allow more startup time if possible. Keep all sign-in links private.
- **Capture fails after an update (“Invalid discriminator”).** Click **Reload**
  on Ventrilo in `chrome://extensions` and refresh affected tabs. When changing
  versions, stop the server and clients, rerun `setup` and update any pinned
  stdio configuration before reloading. CLI and extension versions can differ.
- **Windows `write EOF` at startup.** Check for the x64
  [Microsoft Visual C++ Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)
  and retry `start`.
- **Offline use.** Cache the npm package and runtime first. Your AI provider and
  websites may still need internet access.

### Removing local access

- **Local CLI.** Press **Stop** in the tab to pause. Resume or disable the Store
  extension's optional access on [Local CLI](https://mcp.ventrilo.ai/local-cli).
- **Local MCP.** Revoke access in Monitor under **Settings → Access → Connected
  apps**. App names are self-reported. HTTP registrations have separate grants.
  Stdio clients sharing a Ventrilo home share one grant. Revoking it leaves
  direct CLI access intact if a native host is installed.

For a full cleanup, save any wanted captures first. Stop the server and clients.
`npx -y @ventrilo-ai/browser-control remove` clears **both local modes** in the
selected home, including the native host, generated captures, keys, local server
data and default unpacked extension files. Remove the unpacked entry in
`chrome://extensions` and any MCP configuration or agent skill separately.
Custom extension folders and exported images require separate cleanup.

### Security Notes for Loopback Mode

- **Fixed origin:** Loopback mode binds strictly to `http://127.0.0.1:47821`,
  refuses foreign `Host` headers (`403`), disables OAuth
  `clientIdMetadataDocumentEnabled` (SSRF guard), and disables Miniflare's Local
  Explorer and trigger endpoints.
- **RFC 6265 cookie port-sharing limit:** Per RFC 6265, browsers scope cookies
  by host (`127.0.0.1`) rather than port. Do not run untrusted HTTP servers on
  other ports of `127.0.0.1` (or untrusted SSH port forwards to `127.0.0.1`) in
  the same Chrome profile while signed into `http://127.0.0.1:47821`. If you
  want zero open TCP ports and zero loopback cookies, use **Local Zero-Auth
  Mode** (`npx @ventrilo-ai/browser-control init`, over Chrome Native
  Messaging).
- **Web apps require HTTPS:** Cloud web clients (`claude.ai`, `chatgpt.com`)
  cannot reach `http://127.0.0.1:47821`; use Cloudflare self-host or
  `https://mcp.ventrilo.ai` for web/mobile clients.
