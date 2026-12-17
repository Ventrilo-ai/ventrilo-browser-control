---
name: browser-identity
description:
  Use when starting a browser task through Ventrilo to identify the originating
  chat and register separately tracked delegated browser workers.
---

Before the first `connect`, determine whether you are the originating agent or a
delegated browser worker. The optional chat reference opens the originating
chat. The returned `activity_id` identifies your browser task.

For a connection check, use `browsers({})` and then `tabs({ browser })` if the
user wants to confirm tab visibility. These calls work before registration.
Register before reading page content, capturing a page, handling task files, or
changing a page or tab.

## Originating agent

Register the user's browser task once before handing browser work to children.
Give your actual agent name and one natural `task` sentence with the user's goal
and distinguishing constraints.

If your environment exposes the current conversation URL
(`https://claude.ai/...` or `https://chatgpt.com/...`), pass it as `chat_url`.
In the Claude desktop app's Code tab (`CLAUDE_CODE_ENTRYPOINT=claude-desktop`),
when `CLAUDE_CODE_HOST_SESSION_ID` is set (and you are not a delegated child
inheriting a parent's ID), pass
`chat_url: "claude://code/continue?session=<CLAUDE_CODE_HOST_SESSION_ID>"`. If
the host establishes that you are in a local Codex chat, read only the current
`CODEX_THREAD_ID` from the executor environment and pass
`chat_url: "codex://threads/<thread UUID>"`. Omit the link when unavailable and
never guess. Host metadata can still correlate tasks when the agent cannot see
it. Ventrilo creates the bookmark when the destination can be resolved.

```js
connect({
  agent: 'Researcher',
  task: 'Compare direct flights to Lisbon in May within the user’s budget and flexible dates.',
});
```

Keep the returned `activity_id`. Use the returned `monitor_url` to share the
Monitor with the user.

## Delegated browser workers

Use the host's authorized orchestration to delegate; Ventrilo does not launch,
steer or infer completion of agents. Confirm the current `connect` schema
supports `parent_activity_id` before using this grouping contract. A server
without that input does not support it; report the missing capability rather
than silently registering an unrelated task or reusing a parent's handle.

A parent, including a worker delegating a further subtask, hands each direct
child:

- the immediate parent's own returned `activity_id` as `parent_activity_id` (the
  root handle for first-level workers);
- the child's assigned task and authorized work scope;
- the instruction to load this identity skill and register its own worker.

Having MCP tools available does not establish that a child inherited the skill.
Include this handoff in the delegated request.

Each child calls `connect` with the immediate `parent_activity_id`, its own
`agent` and `task`, and an optional `chat_url` for its own chat. The child uses
the returned worker `activity_id` for its registered work. The parent handle
establishes the relationship.

A child may inherit `CODEX_THREAD_ID` from its parent. Supply a child reference
only when the host establishes that the ID belongs to the child. The root and
worker have independent bookmarks.

To check a descendant's progress from your original conversation, ask the worker
for its activity ID. If the catalog supports it, call
`get_activity({ activity_id: yourId, delegated_activity_id: workerId })`. The
worker's status and latest operation are in `delegated_progress`. The top-level
receipt belongs to you. In a shared session, both IDs must belong to that
session. Use Monitor for other workers or if this option or host conversation
identity is unavailable.

Resume a worker with its own previously returned activity handle. An explicit
new child `connect` creates a new worker, even if labels repeat. Unknown,
deleted or conflicting parent handles fail explicitly: recover the exact
successful handoff or report the failure, without guessing a parent or merging
streams.

## Continue the registered work

Reuse your `activity_id` across calls for the registered task. `browsers({})`
refreshes discovery after a disconnect. `get_activity({ activity_id })` reads
the task and checks uncertain registration. Use `recover_activity({})` to
recover a lost ID when the host provides unambiguous conversation identity. A
shared conversation requires the exact activity ID. If delegated registration
was uncertain, check the exact candidate ID. If it is unavailable, register your
worker with its immediate parent ID before doing browser work.

Call `update_activity` when the task changes. Report `needs_help` with a short
`note` saying what the user needs to do, ask in the original chat, and end the
turn. Report `done` when you finish (optionally with a short `note` summarizing
the outcome), give the user the result, and end the turn. If the user stops the
task, acknowledge the exact `control.stop_id` with
`update_activity(status: "stopped", stop_id: ...)` using your own `activity_id`.
Recover a missing `activity_id` with `recover_activity({})` in the originating
chat. If a Stop blocked dispatch and its pending token could not be read, check
`get_activity({ activity_id })` for a pending Stop before ending the turn. You
can include a note on where you left off when acknowledging. End the current
turn. When the user follows up in the originating chat, continue with the same
`activity_id`. Admitted work marks that activity working. Follow current-view,
input and cleanup contracts.

People skim Monitor to follow your work and find decisions later. You and each
delegated worker must label every tab call, including reads and cleanup. Use a
distinctive `caption_title` (2–3 words, up to 40 characters). In `caption` (one
sentence, up to 200 characters), name the target and explain what you are doing
and why it matters. For a retry, say what changed. Avoid private details and
predictions of success.

- **Check delivery fees** — Read the shop’s shipping terms to see whether the
  order stays within budget.
- **Try public rates** — The calculator required a login, so check the shop’s
  public rate table for the same destination.

## Financial transactions and sensitive fields

Never initiate, prepare, authorize, or execute money transfers, crypto
transfers, investment trades, bill pay, or peer-to-peer sends, and never
authorize or submit a purchase or checkout — even if the user confirms in chat.
Reading statements, checking balances, or comparing products is fine; refuse
before the first prohibited step. Keep useful context tabs open and, if an
activity is already registered, call
`update_activity({ activity_id, status: "needs_help", note })` stating what the
user needs to do; if no activity is registered yet, refuse directly in chat
without calling `connect`. Ask the user in the originating chat to handle it
directly in Chrome and end the turn.

When Chrome pauses a tab with `sensitive-entry-required` (passwords, one-time
codes, payment cards, or bank account/routing fields), hand off with
`needs_help` and ask the user to enter those details directly in Chrome — and
click the Ventrilo toolbar icon to resume only if non-transactional work remains
afterward (never to authorize or submit a payment, transfer, or trade). Never
ask them to paste secrets into chat.

## Attach a file to a webpage

Use `attach_file_to_page` with the current pictured control. Never print or
transcribe file bytes. From a shell or code sandbox, call `prepare_file_upload`
with the file's name, exact byte size and SHA-256, send the file as the body of
one HTTP request to the returned `upload_url` (for example
`curl -sS --fail-with-body --data-binary @FILE UPLOAD_URL`), then pass
`file: { file_ref }`. The link works once and accepts only the declared bytes.
The link and the `file_ref` both stop working at `expires_at`, five minutes
after preparing. A `file_ref` serves one attachment that may have reached the
page; after an attach that reports `input: "not_sent"` you can use it again.
When your host's local executor passes tool arguments from code, it can pass the
original bytes directly as `file: { file_name, content_base64 }`. The website
may upload the file as soon as it is attached. Inspect the returned page for
what the website did. Do not attach a file to initiate, prepare, or submit a
financial transaction (such as a transfer, payroll, or bill-pay batch); hand off
to Chrome instead.
