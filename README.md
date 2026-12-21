# Ventrilo Browser Control

Ventrilo Browser Control lets local and remote AI agents use your own Chrome:
your signed-in sessions, passkeys, and home IP, without attaching
`chrome.debugger` or storing screenshots in the cloud. Run it locally on your
machine, self-host it on Cloudflare Workers, or use managed Cloud — all from the
same codebase.

- **Website & docs:** [ventrilo.ai/mcp](https://ventrilo.ai/mcp) ·
  [Self-Hosting](SELF-HOSTING.md) · [Tool Reference](docs/TOOLS.md) ·
  [Store Verification](VERIFICATION.md) · [简体中文](README_CN.md)
- **Extension:**
  [Chrome Web Store](https://chromewebstore.google.com/detail/lmpoohfhlmpcnkhajlomnblkdaanncip),
  or build it yourself below
- **CLI & local runtime:**
  [`@ventrilo-ai/browser-control`](https://www.npmjs.com/package/@ventrilo-ai/browser-control)
  on npm (requires Node.js `>=22.12.0`)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

---

## How it works

The Chrome extension captures background tabs synthetically without requesting
`chrome.debugger` (no yellow debugging banner, no DevTools lock). Every durable
screenshot and task file stays inside your Chrome profile's local IndexedDB
(auto-pruned after 30 days). Sensitive fields are masked before captures leave
the page, incognito tabs are blocked (`"incognito": "not_allowed"`), and you can
block domains, watch live, scrub step replays, or press **Stop** at any time.

In local Zero-Auth mode, the CLI talks to Chrome directly over Chrome Native
Messaging (`0600` Unix socket / Windows named pipe, zero open TCP ports). In
local Miniflare, self-hosted Cloudflare, or managed Cloud mode, the exact same
Cloudflare Worker relays commands and keeps only task metadata in SQLite Durable
Objects — never persistent screenshot or file bytes.

| Folder                   | Responsibility                                                                                       |
| :----------------------- | :--------------------------------------------------------------------------------------------------- |
| `extension/`             | MV3 service worker, background tab control, Native Messaging client, local IndexedDB storage         |
| `extension/dom-capture/` | Synthetic background DOM capture, sandboxed offscreen rasterizer, private-network fetch restrictions |
| `extension/agents/`      | Live Monitor, step Replay player, Settings, blocked sites, and Connected apps UI                     |
| `cli/`                   | `@ventrilo-ai/browser-control` CLI, Native Messaging host, local Miniflare server, stdio MCP         |
| `src/`                   | Cloudflare Worker: OAuth 2.1 MCP server (`src/mcp/`), relay (`src/browser-bridge/`), sign-in         |
| `tests/`                 | Unit and onboarding tests (`node:test`) mirroring each zone                                          |

---

## Works with

Any MCP client or CLI agent can drive Ventrilo Browser Control:

- **Local CLI & IDE agents:** Claude Code, Antigravity, Codex, Cursor, Windsurf,
  Cline, OpenCode, Pi, or any local agent that can run a CLI or connect to a
  stdio MCP server
- **Remote, web & mobile clients:** Claude, ChatGPT, OpenClaw, Hermes, or any
  hosted, desktop, mobile, or VPS agent that speaks OAuth 2.1 HTTP MCP

---

## Quick start (three ways in)

| Mode                                        | Accounts needed                   | Setup  | Best for                                                               |
| :------------------------------------------ | :-------------------------------- | :----: | :--------------------------------------------------------------------- |
| **1a. Local Zero-Auth** (`init` + CLI)      | **None**                          |  <30s  | Local CLI & IDE agents — zero open TCP ports, ~100 tok startup         |
| **1b. Local Miniflare** (`setup` + `start`) | **None**                          | ~1 min | Full offline Monitor UI + Replay + OAuth 2.1 MCP on `127.0.0.1:47821`  |
| **2. Self-Hosted Cloudflare**               | Your Cloudflare account (`$0/mo`) | ~3 min | Remote or VPS agents & web/mobile clients, zero Firebase               |
| **3. Managed Cloud**                        | Ventrilo OAuth                    |  ~60s  | Web, mobile, and desktop MCP clients — no terminal or Cloudflare setup |

### Mode 1: Local Zero-Auth (Chrome Native Messaging — Zero Open TCP Ports)

Requires **Node.js `>=22.12.0`** and **Chrome**. No accounts, no OAuth, no local
server, and no open TCP ports. Works both for fresh installs and side-by-side
with an existing Ventrilo Cloud extension install in the same Chrome profile.

1. **Install the local Native Messaging bridge** (macOS, Linux, Windows — no
   `sudo`):

   ```bash
   npx -y @ventrilo-ai/browser-control init
   ```

   This opens `https://mcp.ventrilo.ai/local-cli` in Chrome. _(If you use
   multiple Chrome profiles, run with `--no-open` and open that URL in the
   profile you want to control.)_

2. **Install (or reuse) the Chrome extension and enable Local CLI:**
   - Install **Ventrilo Browser Control** (`v1.0.7`+) from the
     [Chrome Web Store](https://chromewebstore.google.com/detail/lmpoohfhlmpcnkhajlomnblkdaanncip)
     if you don't already have it — it returns you straight to the Local CLI
     tab. _(If you already have the extension installed, skip straight to the
     next bullet.)_
   - Click **Enable Local CLI** and approve Chrome’s permission prompt (if a
     confirmation tab opens, click **Enable Local CLI** → **Allow** there). The
     page flips to **Enabled & connected** automatically.
   - The in-tab **Stop** button pauses local control at any time; use **Resume
     Local CLI** on the same page to re-enable it.

3. **Teach your AI agent the CLI commands** ([`SKILL.md`](SKILL.md), ~100 tokens
   startup):

   ```bash
   npx skills add Ventrilo-ai/ventrilo-browser-control
   ```

   Choose **Global** for your agent(s) (and decline `find-skills` if the
   `skills` CLI offers it afterward), then start a new chat. Or install
   `SKILL.md` directly without third-party tools:

   ```bash
   mkdir -p ~/.agents/skills/ventrilo-browser-control && \
   curl -fsSL https://raw.githubusercontent.com/Ventrilo-ai/ventrilo-browser-control/main/SKILL.md \
     -o ~/.agents/skills/ventrilo-browser-control/SKILL.md
   ```

4. **Verify from your terminal** (replace `<tab_id>` with a returned ID):
   ```bash
   npx -y @ventrilo-ai/browser-control tabs
   npx -y @ventrilo-ai/browser-control see <tab_id>          # image mode (default) -> PNG + view ID
   npx -y @ventrilo-ai/browser-control see <tab_id> --mode text
   ```

<details>
<summary>Supported extension IDs &amp; custom builds</summary>

Works out of the box with the official Chrome Web Store extension
(`lmpoohfhlmpcnkhajlomnblkdaanncip`), the self-hosted community build
(`coiphmhkoikcbpjlficfbikdfhdaijeb`), and the local unpacked CLI build
(`bhkaimpfpefnhcjmgedegogehigfimnd`, which requests `nativeMessaging` at install
time). If you build with a custom `--key`, add `chrome-extension://<your-id>/`
to `allowed_origins` in the installed `ai.ventrilo.browser_control.json` Native
Messaging manifest.

</details>

<details>
<summary>Mode 1b (Advanced): Offline Monitor UI &amp; Local Loopback MCP (Miniflare)</summary>

Runs the exact same Cloudflare Worker locally on `http://127.0.0.1:47821` inside
Miniflare (zero Cloudflare account, zero Firebase, full Monitor + Replay + OAuth
2.1):

```bash
npx -y @ventrilo-ai/browser-control setup
# Load unpacked ~/.ventrilo/extension in chrome://extensions (Developer mode)
npx -y @ventrilo-ai/browser-control start
npx -y @ventrilo-ai/browser-control pair
```

Or use the bootstrap script (checks Node `>=22.12.0` and invokes pinned `npx`
without `sudo`):

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/Ventrilo-ai/ventrilo-browser-control/main/install.sh | bash

# Windows PowerShell
irm https://raw.githubusercontent.com/Ventrilo-ai/ventrilo-browser-control/main/install.ps1 | iex
```

Connect any MCP client to the local Miniflare server:

- **Stdio MCP (`mcpServers` JSON):**
  ```json
  {
    "mcpServers": {
      "ventrilo": {
        "command": "npx",
        "args": ["-y", "@ventrilo-ai/browser-control", "mcp-stdio"]
      }
    }
  }
  ```
  _(On Windows, use `"command": "npx.cmd"`. HTTP MCP clients can also connect
  directly to `http://127.0.0.1:47821/mcp` over OAuth 2.1.)_
- **CLI registration example (Claude Code):**
  ```bash
  claude mcp add --scope user ventrilo -- npx -y @ventrilo-ai/browser-control mcp-stdio
  ```

See
[SELF-HOSTING.md](SELF-HOSTING.md#option-b-local-loopback-server-http12700147821)
for loopback security notes.

</details>

### Mode 2: Self-Hosted Remote MCP on Cloudflare (Zero Firebase, Zero Telemetry)

Connect remote or VPS agents and web/mobile MCP clients to your home Chrome
through your own Cloudflare Worker (building from source requires **Node.js
`>=24.13.1 <25`** and **pnpm 10.33.4**; replace `<your-subdomain>` with your
Cloudflare `workers.dev` subdomain):

```bash
git clone https://github.com/Ventrilo-ai/ventrilo-browser-control.git
cd ventrilo-browser-control
pnpm install --frozen-lockfile

# Generates a 256-bit vnt_sk_... access key, dist/self-host/wrangler.json, and matching unpacked extension:
pnpm self-host --origin https://ventrilo-browser-control.<your-subdomain>.workers.dev

npx wrangler secret put SELF_HOST_ACCESS_KEY --config dist/self-host/wrangler.json < dist/self-host/access-key
npx wrangler deploy --config dist/self-host/wrangler.json
```

Verify `https://<your-host>/health`, load `dist/self-host/extension/` in Chrome,
open `https://<your-host>/setup` to pair, and add your remote MCP endpoint:

```bash
# Example: add a remote HTTP MCP endpoint with OAuth 2.1 (e.g. Claude Code)
claude mcp add --transport http --scope user ventrilo https://<your-host>/mcp
```

Full deployment guide and emergency key rotation:
[SELF-HOSTING.md](SELF-HOSTING.md).

### Mode 3: Managed Cloud (`https://mcp.ventrilo.ai`)

1. Install **Ventrilo Browser Control** from the
   [Chrome Web Store](https://chromewebstore.google.com/detail/lmpoohfhlmpcnkhajlomnblkdaanncip)
   (`lmpoohfhlmpcnkhajlomnblkdaanncip`).
2. Add `https://mcp.ventrilo.ai/mcp` as an OAuth 2.1 MCP connector in any
   compatible web, mobile, desktop, or CLI client (for example, in Claude Code):
   ```bash
   claude mcp add --transport http --scope user ventrilo https://mcp.ventrilo.ai/mcp
   ```
3. Approve access and watch tasks live in Monitor.

---

## Updating

- **Chrome Web Store build:** Updates itself automatically.
- **Local CLI host:** Run `npx -y @ventrilo-ai/browser-control@latest init`,
  then toggle the extension off and on in `chrome://extensions` (or restart
  Chrome) to start the updated host. The packaged CLI copies its host into the
  Ventrilo home directory so it survives npm cache cleanup.
- **Local unpacked build (`setup`):** Re-run
  `npx -y @ventrilo-ai/browser-control@latest setup` and click **Reload** on
  **Ventrilo Browser Control (Local)** in `chrome://extensions`.
- **Self-hosted build:** `git pull && pnpm install --frozen-lockfile`, re-run
  `pnpm self-host --origin https://<your-host>` (preserves your existing key
  unless `--rotate-key` is passed), deploy with
  `npx wrangler deploy --config dist/self-host/wrangler.json`, and click
  **Reload** in `chrome://extensions`.

If you install both the Chrome Web Store extension and an unpacked build in the
same Chrome profile, disable one of them so two browser instances don't register
from the same profile.

---

## Permissions, Verification & Tools

- **Threat model & permissions:** Why `<all_urls>` and `document_start` are
  used, private-network SSRF protection, blocked sites, and financial guardrails
  are documented in [SECURITY.md](SECURITY.md).
- **Verifying the Chrome Web Store build:** For releases with a matching
  attested ZIP, verify its provenance first, then compare the store build using
  `npx @ventrilo-ai/browser-control verify --live --expected-zip <store.zip>`.
  See [VERIFICATION.md](VERIFICATION.md).
- **MCP Tool Reference:** See [docs/TOOLS.md](docs/TOOLS.md) for the complete
  tool catalog (discovery, Monitor lifecycle, `see_page`, batched `run_steps`,
  and semantic label targeting).

### Attach a file to a webpage

File attachment uses a two-step contract (`prepare_file_upload` reserves a
5-minute single-use `upload_url` + `file_ref` pinned to exact `size_bytes` and
lowercase `sha256`, then `attach_file_to_page` attaches up to 10 MiB to a
pictured file input without passing raw bytes through the model). Full details
in [docs/TOOLS.md](docs/TOOLS.md#attach-a-file-to-a-webpage).

---

## Extending & Custom Flows

Want to add a reusable authenticated site flow or custom in-browser tool? See
[EXTENDING.md](EXTENDING.md) and the 5 reference flows in
[examples/flows/](examples/flows/):

1. [Logged-in Staging PR Visual QA](examples/flows/staging-pr-visual-qa.md)
2. [Multi-Tab Procurement / Flight Research](examples/flows/multi-tab-research.md)
3. [Daily Dashboard & Inbox Digest](examples/flows/daily-dashboard-digest.md)
4. [Search Console / Business Profile Audit](examples/flows/search-console-audit.md)
5. [Remote Agent Morning Home-Browser Brief](examples/flows/remote-morning-brief.md)

---

## Development

Requires Node.js `>=24.13.1 <25` and `pnpm@10.33.4`.

```bash
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm check          # format, strict typecheck across all zones, eslint, depcruise, unit tests, Worker build
pnpm build:cli      # builds publishable dist/npm/ package (@ventrilo-ai/browser-control)
pnpm check:hygiene  # scans for internal tokens, project IDs, tickets, and placeholders
```

### Developer Workers

Maintainers running isolated personal Workers can generate a per-developer
config and matching unpacked extension with:

```bash
pnpm self-host --origin https://<your-dev-host> --out dist/developer/<name>
```

Deployments always require explicit authorization
(`npx wrangler deploy --config <config>`).

#### File transfer diagnostics

Optional diagnostic checksum tools (`checksum_chat_attachment`,
`checksum_local_file`) require explicit opt-in via
`FILE_TRANSFER_DIAGNOSTICS=true` on a non-production developer hostname and are
omitted from standard production, self-hosted, and local catalogs.
`checksum_chat_attachment` enforces a fail-closed HTTPS host allowlist
defaulting to OpenAI's attachment CDN hosts (`files.openai.com`,
`*.oaiusercontent.com`), configurable via `CHAT_ATTACHMENT_ALLOWED_HOSTS`.

---

## Contributing & Security

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to report bugs and submit pull
requests, and [SECURITY.md](SECURITY.md) to report vulnerabilities privately.

## License

[Apache-2.0](LICENSE) (see [NOTICE](NOTICE) for third-party attributions).
Building, modifying, and self-hosting this for yourself or your team is welcome,
and so is saying your tool is compatible with or built on Ventrilo Browser
Control. If you publish a modified extension, CLI, or hosted service for others
to install, please use your own name and icon and do not present it as the
official Ventrilo Browser Control listing or `mcp.ventrilo.ai` service, so users
can tell them apart.
