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

Start with `tabs` and match the intended profile, title and URL. Profiles share
the bridge. Use `npx.cmd` in Windows PowerShell.

```bash
npx -y @ventrilo-ai/browser-control tabs
npx -y @ventrilo-ai/browser-control see <tab> --mode text
npx -y @ventrilo-ai/browser-control see <tab>
```

Use text for reading. For interaction, inspect the PNG at `image_path` and use
its pixel coordinates with that image's `view`. Keep the numeric `tab` for reads
and navigation. Each input already returns the next image and view. Inspect that
result before requesting another screenshot.

For several visible controls on a stable layout, prefer one `run-steps` call
with 1–8 actions. End the batch at a layout change or decision point. Use
`action` with `write`, `click` or `key`. Replace the sample coordinates.

```bash
npx -y @ventrilo-ai/browser-control run-steps <view> '[{"action":"write","x":120,"y":40,"text":"query"},{"action":"click","x":220,"y":40}]'
```

Pass the JSON as one shell argument. For embedded quotes, build it with a JSON
encoder. Check `state` and each step's `input` even on exit 0. For a stopped
batch, inspect `page.image_path` and resume only unfinished steps with
`page.view`. If the page is missing, read it again. Verify uncertain input
before retrying. Confirm the saved result in the page.

```bash
npx -y @ventrilo-ai/browser-control write <view> <x> <y> "<text>"
npx -y @ventrilo-ai/browser-control click <view> <x> <y>
npx -y @ventrilo-ai/browser-control scroll <view> <x> <y> down
npx -y @ventrilo-ai/browser-control press-key <view> <x> <y> Enter
npx -y @ventrilo-ai/browser-control open "https://example.com"
npx -y @ventrilo-ai/browser-control navigate <tab> "https://example.com"
npx -y @ventrilo-ai/browser-control close <tab>
```

Use `scroll` to reveal offscreen content. Track the tab ID from `open` and close
only tabs you created unless asked otherwise.

For first setup, run `npx -y @ventrilo-ai/browser-control init` and have the
user enable Local CLI in the chosen Chrome profile. If the terminal reports
`EPERM` on `native.sock`, check the agent's socket permissions before
reinstalling. If the user pressed **Stop**, wait for **Resume Local CLI**.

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
