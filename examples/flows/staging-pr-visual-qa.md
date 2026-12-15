# Flow 1: Logged-In Staging PR Visual QA

**Goal:** Verify a staging deployment behind SSO/login in background Chrome
tabs, capture before/after screenshots, and report visual regressions without
stealing focus.

## Steps

1. Call `connect` (or use `npx @ventrilo-ai/browser-control` locally) and share
   `monitor_url`.
2. Open the staging preview URL in a background tab (`open_link`).
3. Inspect the landing page with `see_page` (default `image` mode) and check key
   interactive views (`click`, `scroll`, `see_page`).
4. Capture any broken layout, console banner, or misaligned element with a
   descriptive `caption_title` and `caption` so it appears cleanly in Monitor
   replay.
5. Close task-created tabs (`close_tabs`) and summarize findings with exact URLs
   and observed states.
