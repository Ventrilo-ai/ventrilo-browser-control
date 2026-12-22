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

## Quick start

Pick **one** route. Both local routes require Chrome and Node.js `>=22.12.0`
with npx on the same computer. Neither needs a Ventrilo or Cloudflare account.
Initial downloads require internet access. A cloud AI provider can still receive
the page content its agent reads. In Windows PowerShell, use `npx.cmd` in place
of `npx` throughout this guide.

| Choose                         | When you want                                                                       | Start with                                               |
| ------------------------------ | ----------------------------------------------------------------------------------- | -------------------------------------------------------- |
| [1a. Local CLI](#1a-local-cli) | A shell-capable agent to read and control tabs directly, with an in-tab Stop button | `init` and the Chrome Web Store extension                |
| [1b. Local MCP](#1b-local-mcp) | An MCP tool catalog, live Monitor, Replay and revocable app access on this computer | `setup`, `start`, then `pair` and the unpacked extension |
| 2. Self-hosted Cloudflare      | Remote or web clients to reach Chrome through your own Cloudflare account           | [Self-hosting guide](SELF-HOSTING.md)                    |
| 3. Managed Cloud               | A hosted connector for web, mobile or desktop                                       | [Ventrilo setup](https://mcp.ventrilo.ai/setup)          |

### 1a. Local CLI

The CLI sends commands through Chrome Native Messaging. No OAuth, MCP server or
TCP listener is needed. Local programs running as you can use the bridge without
per-app approval. Consider a dedicated Chrome profile for agent work. For
Monitor history, file tools or an MCP-only client, choose [1b](#1b-local-mcp).

On Linux with Chromium, launch it once before installing the bridge. If you
already ran `init`, launch Chromium and repeat `init` so it finds the profile.

1. **Install the local Native Messaging bridge** (macOS, Linux, Windows — no
   `sudo`):

   ```bash
   npx -y @ventrilo-ai/browser-control init
   ```

   This opens [Local CLI](https://mcp.ventrilo.ai/local-cli) in your default
   browser. Use Chrome for this step. _(If you use multiple Chrome profiles, run
   with `--no-open` and open that URL in the profile you want to control.)_ Keep
   Local CLI enabled in just one profile at a time. Profiles share the local
   bridge. Always check the tab list before acting.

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

3. **Check the connection** with [example.com](https://example.com) open in that
   profile.

   ```bash
   npx -y @ventrilo-ai/browser-control status
   npx -y @ventrilo-ai/browser-control tabs
   ```

   Look for your page in the list. `cloudConnected: false` is normal for direct
   CLI use. Replace `123` with its numeric `tab` value to read it.

   ```bash
   npx -y @ventrilo-ai/browser-control see 123 --mode text
   ```

   To act, omit `--mode text` and inspect the PNG at `image_path`. Use the
   returned `view` ID for your next action. For example, if the page has unique
   City and Preview controls, replace `<view>` with that ID and run

   ```bash
   npx -y @ventrilo-ai/browser-control run-steps <view> '[{"action":"write","label":"City","text":"Oslo"},{"action":"click","label":"Preview"}]'
   ```

   Check `state` and `steps[].input` even on exit 0. If stopped, inspect
   `page.image_path` and continue only unfinished steps with `page.view`. Use
   `see` again if the view is missing or stale. Check the final result on the
   page. See [more examples](skills/ventrilo-browser-control/SKILL.md).

4. **Optionally install the skill** for your agent. For example, to install for
   Codex across projects, run

   ```bash
   npx skills add Ventrilo-ai/ventrilo-browser-control --skill ventrilo-browser-control --global --agent codex
   ```

   For another agent, replace `codex` with its agent name. Omitting `--global`
   can install into your current project. Open a new chat and try “Use the
   Ventrilo CLI to list my Chrome tabs and quote the first sentence on the
   example.com tab.”

If the CLI cannot find Chrome, see
[connection recovery](SELF-HOSTING.md#troubleshooting-local-setup) and
[removing local access](SELF-HOSTING.md#removing-local-access).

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

Use this with a desktop or terminal MCP client running on the Chrome computer.
The local server runs in Miniflare on `127.0.0.1:47821`. Cloud connectors such
as chatgpt.com and claude.ai cannot reach that address. Skip `init` and the CLI
skill.

1. **Prepare the local extension.** Keep the printed paths and pinned MCP
   configuration.

   ```bash
   npx -y @ventrilo-ai/browser-control setup
   ```

2. **Start the server** and keep this terminal open. Wait for the listening
   message.

   ```bash
   npx -y @ventrilo-ai/browser-control start
   ```

3. **Load the extension** in your chosen Chrome profile. Open
   `chrome://extensions`. If switching from 1a, disable the Store extension in
   this profile first. The unpacked build grants Native Messaging at install
   time. If you keep the native host, direct CLI access can still work even
   after you revoke an MCP app in Monitor.

   Enable **Developer mode**, choose **Load unpacked** and select the printed
   directory (normally `~/.ventrilo/extension`). On Mac, press **⌘⇧G** in the
   folder picker, paste the full printed path and press Return. On Windows,
   paste the path into the folder picker. The Web Store build connects to a
   different server. If a tab asks for an access key, close it. The next command
   signs you in.

4. **Pair Chrome** in a **second terminal**.

   ```bash
   npx -y @ventrilo-ai/browser-control pair
   ```

   For multiple profiles, add `--no-open` and open the printed link in the
   profile from step 3. The link works once for 60 seconds. Run `pair` again if
   it expires. In [Monitor](http://127.0.0.1:47821/monitor/), select **Connect
   this browser** and confirm on the next page. Check that Chrome is online.

5. **Choose one connection.** Approve access in the Chrome profile you paired.
   If another profile opens, open the authorization URL in the paired one.

   **HTTP** works well for Codex, multiple clients or short sessions. Keep
   `start` running. Each client registration has its own approval. For Codex,
   run

   ```bash
   codex mcp add ventrilo --url http://127.0.0.1:47821/mcp
   ```

   Check `codex mcp list`. If HTTP shows **Unknown**, check that the server is
   running. For **Not logged in** or **Auth required**, run
   `codex mcp login ventrilo`. Other clients can use the same URL and may prompt
   on the first tool call.

   **Stdio** works well for a single long-running client. Copy the pinned JSON
   from `setup` into its MCP settings. After pairing, press **Ctrl+C** in the
   `start` terminal before launching the client. Watch for approval at startup.
   The client starts its own server and stops it on exit. Reopen the client to
   view Replay. Stdio clients using the same Ventrilo home share one approval.

   Revoke access in Monitor under **Settings → Access → Connected apps**.

6. **Verify in the MCP client.** Ask Ventrilo to list browsers and tabs. After a
   restart the first list can be empty. Keep the client open, retry after 5
   seconds and, if still empty, try once more 25 seconds later. Check for a
   familiar tab in the intended profile. Then ask “Open https://example.com in a
   new background tab, use see_page to quote the first sentence, close just that
   tab and finish the task.” Check that the sentence matches the page. Open the
   completed task in Monitor to replay its steps. CLI `status` and `tabs` check
   1a only.

See
[local setup, troubleshooting and removal](SELF-HOSTING.md#option-b-local-loopback-server-http12700147821)
for installer alternatives, offline limits and recovery.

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
- **Local unpacked build (`setup`):** Stop the server and stdio clients. Re-run
  `npx -y @ventrilo-ai/browser-control@latest setup` and click **Reload** on
  **Ventrilo Browser Control (Local)** in `chrome://extensions`. Replace the
  pinned configuration with the new output and restart your client and server.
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
