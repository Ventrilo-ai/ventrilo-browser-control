# Flow 4: Search Console / Business Profile Audit (Read-Only)

**Goal:** Inspect indexing coverage, top queries, or profile listings inside
authenticated Google Search Console / Business Profile dashboards.

## Steps

1. Open the Search Console or Business Profile dashboard in a background tab
   (`open_link`).
2. Use `see_page(mode="image")` to inspect charts and status cards, and
   `see_page(mode="text")` to extract tabular URL/query lists.
3. If a sign-in or 2FA wall appears, pause immediately
   (`update_activity({ activity_id, status: "needs_help", note: "Sign in or complete 2FA in Chrome" })`)
   and ask the user to sign in inside Chrome.
4. Produce a structured audit summary with prioritized action items and close
   task-created tabs.
