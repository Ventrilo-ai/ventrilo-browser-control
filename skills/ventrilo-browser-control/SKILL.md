---
name: ventrilo-browser-control
description:
  Control the user's logged-in Chrome tabs in the background (no debugger
  banner, no focus theft) via the Ventrilo Browser Control CLI, local MCP or
  remote MCP.
---

# Ventrilo Browser Control

Use the user's real Chrome profile (logged-in sessions, background tabs, zero
focus theft).

## Local CLI (Chrome Native Messaging)

In Windows PowerShell, use `npx.cmd` for these commands. Check `tabs` before
acting. Local CLI shares one bridge across profiles.

```bash
npx -y @ventrilo-ai/browser-control tabs
npx -y @ventrilo-ai/browser-control see <tab>                       # default: image PNG + view ID
npx -y @ventrilo-ai/browser-control see <tab> --mode text           # filtered top-doc prose & links
npx -y @ventrilo-ai/browser-control click <view> <x> <y>
npx -y @ventrilo-ai/browser-control write <view> <x> <y> "<text>"
npx -y @ventrilo-ai/browser-control scroll <view> <x> <y> down
npx -y @ventrilo-ai/browser-control press-key <view> <x> <y> Enter
npx -y @ventrilo-ai/browser-control open "https://example.com"
npx -y @ventrilo-ai/browser-control navigate <tab> "https://example.com"
npx -y @ventrilo-ai/browser-control close <tab>
npx -y @ventrilo-ai/browser-control run-steps <view> '[{"action":"write","x":120,"y":40,"text":"query"},{"action":"key","key":"Enter"}]'
```

Each input command (`click`, `write`, `scroll`, `press-key`, `run-steps`)
returns a fresh `view` ID — pass the latest returned `view` ID to your next
command, or batch consecutive actions into one `run-steps` call.

For first use of the direct CLI, run `npx -y @ventrilo-ai/browser-control init`.
Have the user open the printed Local CLI URL in the intended Chrome profile with
Ventrilo installed, click **Enable Local CLI** if prompted and approve Chrome’s
permission request. Verify with `tabs`. If the user pressed **Stop**, wait for
them to choose **Resume Local CLI** before sending more commands.

## MCP (local or remote)

For local MCP, use the configured MCP tools. The shell commands above require a
separate Native Messaging setup. Only clients running on the same machine can
reach the loopback server.

1. Check readiness with `browsers({})` / `tabs({ browser })` (no task required).
2. Before reading or acting, call `connect` once, reuse `activity_id`, and share
   `monitor_url`.
3. Use `see_page` (`mode="image"` default for layout/input; `mode="text"` for
   prose/links), batch short flows with `run_steps`, and close task-created tabs
   with `close_tabs` when done.
4. On success call
   `update_activity({ activity_id, status: "done", note: "<result>" })` so
   Monitor records the outcome.
5. **Safety boundary:** Never initiate, prepare, or submit financial transfers,
   crypto transfers, trades, bill pay, or checkouts — pause, leave useful tabs
   open, call
   `update_activity({ activity_id, status: "needs_help", note: "<what the user needs to do>" })`,
   and ask the user to complete it in Chrome.
