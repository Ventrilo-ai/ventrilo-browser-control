# Flow 3: Daily Dashboard & Inbox Digest (Read-Only)

**Goal:** Summarize unread notifications, KPI dashboards, or support queues from
logged-in web apps in your Chrome profile without modifying state.

## Steps

1. List existing tabs (`tabs`) to reuse already-open dashboards when present;
   open missing ones in background tabs (`open_link`).
2. Read text-heavy lists with `see_page(mode="text", max_chars=20000)` and chart
   dashboards with `see_page(mode="image")`.
3. Compile a concise bullet digest grouped by urgency with clickable source
   links.
4. Close only the tabs created by this flow (`close_tabs`) and leave
   pre-existing user tabs untouched.
