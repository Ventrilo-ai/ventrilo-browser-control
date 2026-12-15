---
name: setup-ventrilo
description:
  Finish installing the Ventrilo plugin when the user runs plugin setup, and
  open their browser Monitor.
---

Call Ventrilo's `open_monitor` with `open_in_browser: true` and no
`activity_id`. The host can open the web Monitor in the user's browser. Include
the Monitor link returned by the tool so the user can open it directly if their
host does not open it.

Monitor's **Settings → Access** shows browser and app connection status and
offers Chrome setup if needed. Use that screen to finish setup. A browser task
is only needed when the user asks for one.
