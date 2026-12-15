# Self-Hosting Ventrilo Browser Control

Run your own private remote MCP relay + Monitor on **Cloudflare Workers** (zero
Ventrilo account, zero Firebase, zero analytics) — or run 100% locally on your
own machine.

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

If you want the full Monitor UI + OAuth 2.1 Connected Apps completely offline
with zero Cloudflare account:

```bash
npx -y @ventrilo-ai/browser-control setup
# Load unpacked ~/.ventrilo/extension in chrome://extensions
npx -y @ventrilo-ai/browser-control start
npx -y @ventrilo-ai/browser-control pair
```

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
