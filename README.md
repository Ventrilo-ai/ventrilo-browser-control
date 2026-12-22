# Ventrilo Browser Control

Ventrilo Browser Control lets local and remote AI agents use your own Chrome:
your signed-in sessions, passkeys, and home IP, without attaching
`chrome.debugger` or storing screenshots in the cloud. Run it locally on your
machine, self-host it on Cloudflare Workers, or use managed Cloud — all from the
same codebase.

- **Website & docs:** [ventrilo.ai/mcp](https://ventrilo.ai/mcp) ·
  [Self-Hosting](SELF-HOSTING.md) · [Tool Reference](docs/TOOLS.md) ·
  [Store Verification](VERIFICATION.md) · [简体中文](README_CN.md)
- **CLI & local runtime:**
  [`@ventrilo-ai/browser-control`](https://www.npmjs.com/package/@ventrilo-ai/browser-control)
  on npm

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

---

## Quick start

| Choose                                         | Use it when                                                            |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| [1a. Local CLI](#1a-local-cli)                 | Your agent can run shell commands. This is the fastest setup.          |
| [1b. Local MCP](#1b-local-mcp)                 | You want MCP tools, Monitor, Replay or app approvals on this computer. |
| [Self-hosted Cloudflare](SELF-HOSTING.md)      | You run the server for remote clients.                                 |
| [Managed Cloud](https://mcp.ventrilo.ai/setup) | Ventrilo hosts the server for you.                                     |

For either local route, use Chrome and Node.js 22.12+ on the same computer. No
account required. Your AI provider may receive the content your agent reads.

### 1a. Local CLI

1. Run this once. Add `--no-open` to choose the Chrome profile yourself. On
   Linux with Chromium, launch Chromium first.

   ```bash
   npx -y @ventrilo-ai/browser-control init
   ```

2. On the [Local CLI](https://mcp.ventrilo.ai/local-cli) page, install the
   [Chrome extension](https://chromewebstore.google.com/detail/lmpoohfhlmpcnkhajlomnblkdaanncip)
   (1.0.7+) if needed. Choose **Enable Local CLI** and allow access in just one
   Chrome profile. Programs running as you can now control that profile. Press
   **Stop** in a tab to pause.

3. When you see **Enabled & connected**, open [example.com](https://example.com)
   in that profile and ask your agent

   > Use `npx -y @ventrilo-ai/browser-control tabs` to find my example.com tab
   > and `see <tab> --mode text` to quote its first sentence. Leave my tabs
   > unchanged.

[Connection help](SELF-HOSTING.md#troubleshooting-local-setup) ·
[Remove access](SELF-HOSTING.md#removing-local-access)

<details>
<summary>Try it by hand or install the optional agent skill</summary>

Run `npx -y @ventrilo-ai/browser-control tabs`. Find your page and replace `123`
with its tab number.

```bash
npx -y @ventrilo-ai/browser-control see 123 --mode text
```

The [CLI skill](skills/ventrilo-browser-control/SKILL.md) has examples for
clicking, typing and running several steps together. To install it for Codex
across projects, run the command below and start a new chat.

```bash
npx skills add Ventrilo-ai/ventrilo-browser-control --skill ventrilo-browser-control --global --agent codex
```

</details>

<details>
<summary>Supported extension IDs &amp; custom builds</summary>

For a local unpacked extension without a store install, run `init` and `setup`.
Load the printed extension directory in **Developer mode** at
`chrome://extensions` in a separate profile. This build grants Native Messaging
at install time. For direct CLI only, close any sign-in tab, skip `start` and
`pair`, and check `tabs`. Keep only one profile connected.

Works out of the box with the official Chrome Web Store extension
(`lmpoohfhlmpcnkhajlomnblkdaanncip`), the self-hosted community build
(`coiphmhkoikcbpjlficfbikdfhdaijeb`), and the local unpacked CLI build
(`bhkaimpfpefnhcjmgedegogehigfimnd`, which requests `nativeMessaging` at install
time). If you build with a custom `--key`, add `chrome-extension://<your-id>/`
to `allowed_origins` in the installed `ai.ventrilo.browser_control.json` Native
Messaging manifest.

</details>

### 1b. Local MCP

Use a desktop or terminal MCP client on this computer. Skip `init` and the Web
Store extension.

1. Prepare the local extension.

   ```bash
   npx -y @ventrilo-ai/browser-control setup
   ```

2. In `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**
   and select the printed folder. On Mac, press **⌘⇧G** to paste the path.
   Switching from 1a? Disable the Store extension in this profile. An installed
   CLI host can still control the unpacked build independently of MCP approvals.

3. Pair Chrome on this computer. Run the printed `start --pair` command and
   leave it running. For a different Chrome profile, add `--no-open` and open
   the link there. Choose **Connect this browser** if prompted.

4. Choose **HTTP** for separate app approvals and Replay after your app quits.
   Choose **stdio** to let your app start the server. Stdio clients using the
   same Ventrilo home share one approval. Click **Connect** in the same Chrome
   profile when prompted.

   - **HTTP** · Keep the terminal open. Use `http://127.0.0.1:47821/mcp`. For
     Codex, run this in another shell.

     ```bash
     codex mcp add ventrilo --url http://127.0.0.1:47821/mcp
     ```

   - **stdio** · Use the printed Codex stdio command or paste the JSON into your
     client's MCP settings. Close the `start` terminal after quitting the app.
     Next time, open the app to use Ventrilo or view Replay.

Ask your agent “Use Ventrilo to open example.com in a new tab, quote the first
sentence and close just that tab.” Replay the task in
[Monitor](http://127.0.0.1:47821/monitor/). If you stop the HTTP server, restart
it without `--pair`.

[Connection help](SELF-HOSTING.md#troubleshooting-local-mcp) ·
[Revoke access](SELF-HOSTING.md#removing-local-access)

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

## How it works

The Chrome extension captures background tabs synthetically without requesting
`chrome.debugger` (no yellow debugging banner, no DevTools lock). Monitor stores
replay screenshots and task files in the Chrome profile's IndexedDB. The direct
CLI also writes PNG files to `~/.ventrilo/captures/` or your chosen `--out`
path. Sensitive fields are masked before captures leave the page, incognito tabs
are blocked (`"incognito": "not_allowed"`), and you can block domains, watch
live, scrub step replays, or press **Stop** at any time.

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

## Updating

- **Chrome Web Store build:** Updates itself automatically.
- **Local CLI host:** Run `npx -y @ventrilo-ai/browser-control@latest init`,
  then toggle the extension off and on in `chrome://extensions` (or restart
  Chrome) to start the updated host. The packaged CLI copies its host into the
  Ventrilo home directory so it survives npm cache cleanup.
- **Local unpacked build (`setup`):** Stop the server and stdio clients. Re-run
  `npx -y @ventrilo-ai/browser-control@latest setup` and click **Reload** on
  **Ventrilo Browser Control (Local)** in `chrome://extensions`. For stdio,
  replace the pinned JSON with the new output. Restart the server for HTTP and
  reopen your client.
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
