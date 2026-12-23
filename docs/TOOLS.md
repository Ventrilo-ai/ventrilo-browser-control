# Ventrilo Browser Control — MCP Tool Reference

For every tab tool, including reads and cleanup, supply a distinctive
`caption_title` (2–3 words, 40 characters maximum) and `caption` (one sentence,
200 characters maximum). Name the target and explain why the action helps. State
what changed on retries. These labels let users skim Monitor across tabs and
agents. For example, **Check deposit terms** — “Read the hotel’s cancellation
policy to see whether the deposit is refundable.”

`see_page` defaults to `mode="image"` (returning a fresh screenshot and action
`view` ID); pass `mode="text"` for filtered top-document prose, lists, and
links.

For a shell agent that needs direct access without the MCP catalog, use the
[local CLI](../README.md#1a-local-cli). Its built-in `--help` includes an
example batch. The [CLI skill](../skills/ventrilo-browser-control/SKILL.md) is
optional.

---

## Account Discovery & Product Help (No Activity Required)

| Tool                | Description                                                                     |
| :------------------ | :------------------------------------------------------------------------------ |
| `browsers`          | List connected Chrome profiles and any profile needing an extension update      |
| `tabs`              | List open HTTP(S) tabs in a connected Chrome profile (omitting blocked domains) |
| `get_ventrilo_help` | Read server-hosted Ventrilo capabilities, FAQ, and usage guides                 |

## Activity & Monitor Lifecycle

| Tool               | Description                                                                                              |
| :----------------- | :------------------------------------------------------------------------------------------------------- |
| `connect`          | Register a browser task (or child worker via `parent_activity_id`) and get `activity_id` + `monitor_url` |
| `update_activity`  | Update task status (`working`, `needs_help`, `done`, `stopped`), note, or `chat_url`                     |
| `get_activity`     | Retrieve an exact existing activity's current state and Monitor URL                                      |
| `recover_activity` | Recover the originating chat's active `activity_id` (e.g. after Stop or reconnect)                       |
| `open_monitor`     | Return an authenticated Monitor link / global Monitor UI view                                            |

Keep the `activity_id` from `connect`. If your client supplies no conversation
identity, `recover_activity` returns `activity-unavailable`. Use the saved ID
with `get_activity` in the original conversation before reading the page. Save
any note first. A new page read can return the task to working and clear the
note. Respect a pending Stop. Task status alone cannot confirm that a previous
input took effect. Check the current page or a receipt before continuing and
never repeat an uncertain action. A new conversation may lack access to the old
handle. A Monitor link is not an activity ID.

Have each worker report its ID to its parent at registration. To check progress,
use `get_activity({ activity_id: yourId, delegated_activity_id: workerId })`.
The top level still describes your task. Read the worker's status,
`retained_requests` and `latest_request` under `delegated_progress`. The latest
request uses admission order and `at` is Unix time in milliseconds. A zero count
means Monitor has no retained requests for that worker. The call requires your
original host conversation and a live delegation chain. In a shared session,
both IDs must belong to that session. Use Monitor for other workers or if
conversation identity or this option is unavailable.

## Observation & Search

| Tool        | Description                                                                                                                                                                |
| :---------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `see_page`  | Observe a tab (`mode="image"` default returns PNG + action `view`; `mode="text"` returns filtered top-document text with `max_chars`/`offset` windowing & heading outline) |
| `find_text` | Find the next case-insensitive text match across top document and reachable iframes, reveal it, and return a fresh image                                                   |

If a tool reports `page-capture-failed` with `input: "sent"`, the browser
received the input. Check the result before repeating it. For example, scrolling
through a large blank area can leave no usable image. Use `see_page` in text
mode or `find_text` with a known phrase to locate content again.

## Navigation & Tab Management

| Tool           | Description                                                                              |
| :------------- | :--------------------------------------------------------------------------------------- |
| `open_link`    | Open an HTTP(S) `url` or protected `link_ref` in a new background tab                    |
| `navigate_tab` | Load an HTTP(S) URL in an existing tab (`observed` / `redirected` / `requested` receipt) |
| `reload_tab`   | Reload an existing HTTP(S) tab and return a fresh image and action view                  |
| `close_tabs`   | Close 1–100 unique HTTP(S) tab IDs in bulk with per-tab receipts                         |

A completed browser action can land on an error page. When available,
`response_status` on an image or text observation is the HTTP status of the top
document. Monitor marks HTTP errors separately from the action result. A 404
means the resource was missing, and a 429 means the site rate limited the
request. A 403 alone cannot establish a bot check. Describe an observed
challenge in the next caption or ask for help. Check the page even on a 200. A
missing status leaves the response unknown. A navigation load error is reported
separately in `navigation.loading_state`.

## Page Interaction & Batched Steps

| Tool             | Description                                                                                                                                                                |
| :--------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `click`          | Click pictured coordinates `(x, y)` in a `view` or a unique semantic `label` (`tab` or `view`), returning an image (default) or `observe="text"` receipt                   |
| `drag`           | Drag an object or resize handle in a current `view` from `(x,y)` to `(to_x,to_y)` across a frame-free top-page path. Inspect the fresh image for the actual result.        |
| `scroll`         | Scroll `up`, `down`, `left`, or `right` under pictured coordinates and return a fresh image                                                                                |
| `seek_video`     | Set the current time (in seconds) of one pictured `<video>` at `(x, y)` without touching playback state, returning a fresh image + `current_time`/`duration`               |
| `inspect_video`  | Read metadata (`covered`, `buffered`, `seekable`, dimensions), chapters, and WebVTT/SRT/TTML/HLS caption or thumbnail tracks from a pictured `<video>` without mutating it |
| `sample_video`   | Capture 1–16 timestamped frames from a pictured `<video>` into one cropped contact-sheet PNG (`source="frames"` default or `source="thumbnails"` VTT sprites)              |
| `write`          | Replace an editable field (native text/number or `contenteditable`, including shadow DOM) by coordinates or unique `label` (`observe="image"` or `"text"`)                 |
| `write_fields`   | Replace 1–8 native text/number fields (`view` coordinates or `tab`/`view` labels), then observe once (`observe="image"` or `"text"`)                                       |
| `click_points`   | Click 1–8 pictured points in one view in order, then observe once                                                                                                          |
| `click_sequence` | Click 1–8 targets sequentially (coordinates first, then exact unique semantic control labels; `observe="image"` or `"text"`)                                               |
| `press_key`      | Send a single control key (`Enter`, `Escape`, `Backspace`, `Delete`, `Arrow*`, `Home`, `End`, `PageUp/Down`; `observe="image"` or `"text"`)                                |
| `run_steps`      | Execute 1–8 ordered `click`, `write`, `key`, and `read_text` steps on a `view` or `tab`, then observe once (`observe="image"` or `"text"`)                                 |

For app shortcuts, pass a pictured point and an object such as
`key={"shortcut":"t"}` or `key={"shortcut":"b","meta":true}` to `press_key`. Use
a lowercase letter or digit with optional `ctrl`, `meta`, `alt` and `shift`. For
a custom editor, click its visible text first. At that same point in the
returned view, add `"focused_editor":true` to the shortcut or send
`key={"paste":"plain text"}` for a single paste event at the selection. Each
event requires a new view. A canvas editor must activate its textbox on click or
keep its focused textbox frame inside the canvas container. If a shortcut stops
after keydown, inspect a fresh view before proceeding. Check the result of each
event. Pages can ignore synthetic input. No system clipboard access or browser
shortcuts are involved. Use `write` for field replacement. Batch key steps
accept control keys only.

## Attach a file to a webpage

| Tool                  | Description                                                                                                                                                                          |
| :-------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare_file_upload` | Reserve a 5-minute one-time `upload_url` + `file_ref` (exact `size_bytes` + lowercase `sha256`) so file bytes stream directly from a shell/sandbox without passing through the model |
| `attach_file_to_page` | Attach one file (up to 10 MiB via `{ file_ref }` or `{ file_name, content_base64 }`) to a pictured file input control                                                                |

## Embedded Monitor UI (Verified MCP-Apps Hosts Only) & Optional Hosted Feedback

| Tool                     | Visibility / Scope                                  | Description                                                                                                      |
| :----------------------- | :-------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| `monitor_panel`          | App-only (`visibility: ["app"]`, verified UI hosts) | Open a conversation-scoped Monitor panel                                                                         |
| `monitor_read`           | App-only (`visibility: ["app"]`, verified UI hosts) | Read account-scoped Monitor snapshots, images, connected apps, and usage analytics                               |
| `monitor_update`         | App-only (`visibility: ["app"]`, verified UI hosts) | Apply generation-fenced everyday Monitor actions (stop, pin, archive, chat link, rename, analytics, delete task) |
| `submit_bug_report`      | Hosted inbox only                                   | Submit user-approved bug report text (always requires explicit user approval)                                    |
| `submit_feature_request` | Hosted inbox only                                   | Submit user-approved feature request text (always requires explicit user approval)                               |
