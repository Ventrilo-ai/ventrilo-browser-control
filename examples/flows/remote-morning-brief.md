# Flow 5: Remote Agent Morning Home-Browser Brief (VPS / Remote Agent → Home Chrome)

**Goal:** Drive your home Chrome from any remote or VPS agent over your
self-hosted Cloudflare Worker (`AUTH_MODE=access-key`).

## Setup

1. Self-host your Worker via [SELF-HOSTING.md](../../SELF-HOSTING.md)
   (`pnpm self-host --origin https://<your-worker>.workers.dev`).
2. Configure your remote MCP client or VPS agent with your Worker's `/mcp`
   endpoint and OAuth 2.1 grant (or
   [`SKILL.md`](../../skills/ventrilo-browser-control/SKILL.md)).

## Flow

1. Verify home Chrome is online with `browsers({})` (no task created if laptop
   is asleep).
2. Register the morning brief task with `connect` and send `monitor_url` to your
   chat or notification channel.
3. Open your target logged-in sites in background tabs, extract updates via
   `see_page`, close task-created tabs, and post your morning digest.
