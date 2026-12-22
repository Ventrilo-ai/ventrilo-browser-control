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

Follow [1b. Local MCP](README.md#1b-local-mcp) for the complete setup. For
direct terminal commands without a server, follow
[1a. Local CLI](README.md#1a-local-cli).

### Alternative installers

These run only the `setup` step with a pinned npm release. Continue with the
printed `start` and `pair` commands in separate terminals. Load the printed
extension directory in Chrome before pairing.

```bash
# macOS or Linux
curl -fsSL https://raw.githubusercontent.com/Ventrilo-ai/ventrilo-browser-control/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/Ventrilo-ai/ventrilo-browser-control/main/install.ps1 | iex
```

### Troubleshooting local setup

- **CLI disconnected.** Open Chrome in the intended profile. Check that the
  extension is on in `chrome://extensions`. Visit
  [Local CLI](https://mcp.ventrilo.ai/local-cli) and choose **Enable Local CLI**
  or **Resume Local CLI** if prompted. If the site is unreachable, open
  `chrome-extension://lmpoohfhlmpcnkhajlomnblkdaanncip/local-cli.html` directly
  in that profile with the Store extension installed. If permission is granted
  but the host is missing, repeat `init` as the same desktop user, restart
  Chrome and try `tabs` again. On Linux, if the Chromium manifest was missing
  from the output, launch Chromium once and rerun `init` so it finds the
  profile.
- **CLI sees the wrong tabs.** Disable Local CLI in other profiles. `--no-open`
  only lets you choose where to open the setup page. Run `tabs` to check which
  profile is connected. Match a familiar tab again after restarting Chrome. Tab
  IDs can change.
- **PowerShell blocks npx.ps1.** Use `npx.cmd` instead of `npx`.
- **Windows reports `write EOF` at startup.** One possible cause is a missing
  runtime for the local MCP server. Check that the
  [Microsoft Visual C++ Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)
  for x64 is installed and retry `start`.

### Troubleshooting local MCP

- **Offline use.** Download the npm package and runtime first. The relay, OAuth,
  Monitor and Replay run locally. An empty npm cache, remote AI provider or
  external website may still require internet access.
- **Port 47821 is in use.** Check for a running `start`, an active stdio client
  or a forwarded VM port. Keep your existing server running if it belongs to
  this Ventrilo home. Otherwise identify the listener and resolve the conflict
  before pairing. A healthy endpoint alone cannot identify it.
- **No browser listed.** Check [server health](http://127.0.0.1:47821/health),
  then open [Monitor](http://127.0.0.1:47821/monitor/) in the paired Chrome
  profile. Choose **Reconnect** if the extension is offline. If signed out, run
  `pair` again. A successful sign-in alone does not connect the browser.
- **Codex HTTP is configured but cannot connect.** `codex mcp add` can save the
  URL while the server is offline. If `codex mcp list` shows **Unknown** or
  login reports **OAuth metadata discovery failed**, check
  [server health](http://127.0.0.1:47821/health) and run the printed `start`
  command if needed. Once reachable, run `codex mcp login ventrilo` for **Not
  logged in** or **Auth required**. If it shows **OAuth**, credentials may still
  be saved even with the server down. If the client opened while offline and
  still has no tools, reload its MCP configuration or start a new session with
  the server running. Check for Ventrilo tools before signing in again. A
  revoked grant may still display **OAuth**. If the client reports **Auth
  required**, use `codex mcp login ventrilo` and approve the new grant.
- **No app listed.** Use the client's login command or request a tool. Approve
  the connection in the paired profile. If approval times out or you cancel,
  restart the client and use the new approval link. A stdio client can time out
  during startup before you finish approving. Check its server log (stderr) for
  the link and allow more startup time if the client supports it. Keep pairing
  and approval links private.
- **After restarting.** Keep `start` running for HTTP, multiple clients or
  short-lived commands. A stdio client can start its own server and stops it on
  exit. If the first browser list is empty, keep the client open and retry after
  5 seconds, then once more after another 25 seconds. These are checkpoints.
  Chrome can take more than a minute to reconnect and eventually stops trying.
  If still offline, choose **Reconnect** in Monitor in the paired profile.
- **Revoke access** in Monitor under **Settings → Access → Connected apps**.
  Local clients supply their own names. The suffix distinguishes grants with the
  same name and does not verify the app's identity. HTTP registrations have
  separate grants. Clients using `mcp-stdio` with the same Ventrilo home share
  one approval. Revoking it affects all of them.
- **Capture fails after an update.** Even after restarting Chrome, the old
  extension code can remain active. Go to `chrome://extensions`, click
  **Reload** on Ventrilo and refresh the affected tabs. Retry the read once the
  browser is online. This also applies to an “Invalid discriminator” error from
  older builds.
- **Changing versions.** Stop the server and stdio clients, rerun `setup`,
  reload the unpacked extension and update the client configuration from the new
  output. The CLI package and extension use different version numbers.

### Removing local access

To pause 1a, press **Stop** in the tab. Use
[Local CLI](https://mcp.ventrilo.ai/local-cli) to resume or disable optional
access in the Store extension. To disconnect a 1b client, revoke it in Monitor.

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
