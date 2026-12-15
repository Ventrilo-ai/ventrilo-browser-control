# Flow 2: Multi-Tab Procurement / Flight Research

**Goal:** Compare 3–5 vendor or travel sites in parallel background tabs without
closing the user's existing tabs or submitting any booking/checkout.

## Steps

1. Discover the connected Chrome profile ID with `browsers({})`, then register
   the task with `connect` and share `monitor_url`.
2. Open each vendor/airline search page in separate background tabs
   (`open_link`).
3. Inspect each tab first with `see_page` (`mode="image"` to get an action
   `view` for coordinate steps, or `mode="text"` to read semantic control labels
   and comparison tables), then run short filter/search sequences (`run_steps`
   with `observe="text"` or `"image"`).
4. Extract exact prices, dates, cancellation rules, and direct links.
5. **Stop before checkout:** Leave the top candidate tabs open if the user wants
   to book manually, close discarded tabs (`close_tabs`), and present a
   comparison table.
