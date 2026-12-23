# Architecture

Dragging is deferred.

Browser tools over authenticated remote MCP → account-scoped WebSocket bridge →
Chrome extension. The model observes images or cleaned loaded-DOM text. MCP
ingress accepts both `/mcp` and `/mcp/`, matching the resource URLs exposed by
OAuth discovery. Each exact endpoint uses the same SDK handler, host/origin
validation and authentication; unrelated paths remain unavailable. Coordinate
input uses current pictured views; supported named sequences use semantic
control names. Explicit task IDs group observations; file receipts retain their
exact extension/profile identity. MCP instructions distinguish account discovery
from registered browser work. They describe explicit text mode for prose, links
and lists and image mode for pictured interaction.

`see_page(tab, mode?, max_chars?, offset?)` defaults to the existing image path.
Explicit `text` mode uses Capture's serialized `text.ts` collector, without
rendering, scrolling, navigation, DOM mutation or an action view. It walks the
loaded top document and composed shadow/slot content in DOM order. Collection
excludes visually hidden elements (`display: none`,
`content-visibility: hidden`, `opacity: 0`, and native
`checkVisibility({ opacityProperty: true })` failures while preserving
`display: contents` and `<option>`/`<optgroup>` elements whose closed `<select>`
items report invisible in Chromium) and HTML/ARIA chrome landmarks (`<nav>` and
`role="navigation"` everywhere, `<header>`, `<footer>`, `<aside>`, and
`role="banner"|"contentinfo"|"complementary"` outside `main`/`article`, plus
`<search>` and `role="search"` outside `main`/`article` once bottom-up
`hasContentRoot` confirms they do not wrap `main`/`article`). Its bounded local
block tree separates collection, bottom-up analysis, selection and
serialization. Text density, linked characters, child density sums, neighboring
content and floating/overlay geometry inform generic navigation and
consent-overlay pruning. This is a DensitySum-inspired adaptation, not the
original CETD implementation. Code, data tables, substantive prose, explicit
main/article regions (propagated bottom-up so no ancestor of `main`/`article` is
pruned) and repeated compound records protect coherent content. Link density
alone does not reject those regions. Outside `main`/`article`, `position: fixed`
or dialog consent overlays (carrying a cached, bounded linear camelCase-split
generic consent/cookie/privacy marker—excluding plain `settings` dialogs—or
directly inside a bounded non-root, non-content wrapper carrying one, bounded in
prose and length, with interactive controls) are replaced by a single
`[Consent overlay omitted]` placeholder while counting as omitted chrome, and
`position: fixed` link-heavy bars (`height <= 140 px`, `width >= 320 px`,
excluding dialogs/tablists and their descendants, native or `role="heading"`
headings, and prose) are pruned as chrome, while ordinary interactive modals,
tablists and in-flow content remain visible. In-flow density-based pruning keeps
the delimiter-only generic markup noise token rule on `id`/`class`; unmarked
link collections remain because navigation and useful link collections can have
identical density. Short context beside content is protected, and data-table
protection covers every descendant. Incomplete collection, including clipped
text, never establishes a subtree's absence of content. This heuristic can
retain noise or omit useful content.

Headings (including single-heading linked cards emitted as `## [Title](url)`),
lists, `<pre>` code blocks (fenced with a bounded CommonMark backtick or tilde
fence sized across serialized lines—up to 64 chars when both fence characters
appear—so literal fences cannot close early), computed `white-space`
preservation (preserving inline whitespace-only text nodes between inline
siblings while collapsing block-child indentation and never suppressing markdown
structure or breaking link lines) and nonempty HTTP(S) links remain. Nested
layout wrappers inside headings, links and data-table cells avoid breaking
markdown lines while layout tables preserve paragraph breaks. Native tables with
headers/captions or explicit table/grid roles retain cell separators;
layout-table cells use spaces and rows use newlines. Embedded documents and
explicitly labeled images/SVGs (`alt`, `aria-label`, `aria-labelledby`, `title`
attribute, or bounded direct SVG `<title>` traversal up to 64 nodes / 1,000
chars at any size), media elements, and unlabeled images/SVGs that are not
rendered as small icons (`<= 32×32 px`) are explicitly labeled; standalone
empty-alt images (`alt=""`) are omitted uncounted, small unlabeled icons (`> 0`
and `<= 32×32 px`) are omitted from text while incrementing
`omitted_subtrees.graphics`, and icon-only, icon-font (`aria-label`/`title`),
`alt=""`-only, and protected links remain visible (including inside `<li>` and
headings) via bottom-up selection and anchor-label or
`[Graphic or media omitted]` fallback. Omission counts cover encountered
excluded regions, not all descendants. Collection admits at most 50,000 nodes
and 1,000,000 source text characters, reserving the second half of the same
two-second deadline for analysis/emission. Output remains capped at 120,000
characters. A limit reports `limited_by` and disables pruning of incomplete
subtrees. Captured prefix text is emitted when budget remains; deadline
exhaustion during analysis/selection can return empty text with
`limited_by: time`. The separate 15-second outer deadline and final top-document
check remain. Native field values, generated CSS text, child-document text and
graphical text are not extracted.

Bridge owns the image/text wire union and rejects a response in the wrong mode.
Text's serialized collector imports only its wire type through Bridge's public
entry. The dependency and lint rules register this type-only boundary. Optional
`max_chars` and `offset` are validated and applied in MCP
(`src/mcp/text-window.ts`) after the extension returns the cleaned `PageText`,
so the Bridge/extension wire contract stays unchanged and older extensions
remain compatible. Omitting both returns the full extracted text up to 120,000
characters in the existing shape; supplying either returns a
paragraph/line-snapped slice (avoiding UTF-16 surrogate splits at both ends and
keeping `[protected link to ...; link_ref: ...]` tokens intact, extending past
`max_chars` up to 360 chars when a single token starts at `offset`) with
`window` metadata (`offset`, `end_offset`, `total_chars`, `has_more`,
`next_offset`, plus an initial heading `outline`—empty array when none are
found—and optional `outline_truncated` on `offset === 0 && has_more`) before the
text body. Outlines respect CommonMark backtick and tilde code fences from the
updated collector and remain best-effort for older collectors without changing
the wire schema. Each call re-extracts the live page and replaces earlier
`link_ref` references; a changed `total_chars` indicates offsets shifted on a
later read. MCP puts tab identity, scope, omissions, the collector limit and any
window metadata before the text body and keeps a short coverage reminder
specific to each mode. The Bridge preserves transport uncertainty while
identifying explicit text reads as sending no page input. A new read samples the
current document. Lazy loading, virtualization and heuristic filtering limit
what a text read can establish. Existing image guards, rendering and timing
meanings remain unchanged. Roll out the compatible Worker before the extension;
refresh the host catalog before live use. Source/build availability alone does
not establish deployment or runtime correctness.

Text mode withholds query and fragment destinations carrying recognized
credential parameter names. It returns the link label and destination host with
a reference for the existing `open_link` tool. References are held in the top
document's isolated world, with at most 128 from the latest text read and a
two-minute lifetime. Capture checks the same current document, page URL,
connected anchor and unchanged exact destination before opening the existing
background tab path. The exact address stays in Chrome and is not included in an
open result or Chrome error text. Ordinary links retain their full destinations.
The rule covers explicit names such as signatures and access tokens in query
parameters, hash routes and one nested URL parameter, including path-relative
destinations. Unknown parameter names, path secrets and credentials shown as
ordinary page content remain outside this coverage. Deploy the Worker before
loading an extension that advertises `protected_text_links`.

### Editable field privacy

Capture owns the disclosure and input rules. Password inputs, password, payment
and one-time-code autocomplete markers, and explicit bank account and routing
identifiers on native text controls require manual entry. Image serialization
uses a fixed filled hint for these fields. Ordinary controls show their live
values and ordinary custom editors render their contents. Chrome withholds
invalid native drafts from the value getter, so images indicate invalid input.
Internally scrolled native text controls can render from the start of their
value. The serializer carries live form validation and placeholder selector
states separately. It retains a masked editor's used size, including flex and
single-line inline layout. A fragmented inline sensitive editor prevents image
capture when changing its content would move pictured controls. Text reads omit
native field values and sensitive editor contents. Both capture walks retain
nested slot owners so a marked editor can withhold its assigned contents.
Semantic labels omit mutable text field values and text under editor roots. The
same image serializer feeds direct and monitor captures, including composed
child documents. A document using browser editing mode is unavailable for
observation. Secrets in unmarked fields, ordinary page content, metadata and
opaque image pixels fall outside field masking.

Single writes and batch preflight reject a marked target before any focus or
selection. The prepared editor is checked again before focus, selection and
insertion, and key input checks its live recipient. Native find skips matches
bound to masked editors and restores their scroll effects before revealing an
ordinary match. When there is no accepted match it also restores focus and
selection. Find reports incomplete coverage if it cannot verify ownership or
reaches its per-document match budget. A sensitive-entry rejection clears the
view, pauses the tab before release of Capture's tab lock, and clears the live
tab overlay. Chrome session storage retains that pause across worker restarts
with the `PAUS` toolbar badge. Clicking Ventrilo's toolbar button in that tab
resumes it. Agent and monitor observations both honor the pause.

The Monitor account database owns one account-wide set of domain and exact
origin/path exclusions. Viewing and editing page exclusions requires an
authenticated browser session in hosted Monitor Settings (`/monitor/`), with
same-origin checks, the current Monitor generation, and the policy revision
returned with the loaded rules. Embedded MCP App Settings keeps Blocked sites
discoverable via a one-click `openLink` handoff (`?settings=privacy`) to hosted
Monitor rather than authorizing reads or writes through an MCP OAuth grant.
Chrome reserves the configured Worker origin from agent browsing, independently
of editable page exclusions. Policy survives a browser-history and file reset.

An authenticated browser socket receives the current policy during registration
and updates in socket order before subsequently admitted commands. Chrome checks
tab admission, current document and frame access, and action destinations.
Navigation checks the current source and destination against the policy in the
same turn that dispatches to Chrome. For a bounded excluded child, the image
marks its region unavailable. Tab lists omit excluded metadata and redact a
paused page. They display bounded HTTP(S) origins and paths and use a fixed
label for unsupported addresses. Domain matching ignores a DNS root dot on both
the rule and live hostname. These controls apply to new observations. Previous
local exclusions continue guarding the original profile. A person can load them
into hosted Settings from that profile and save them to the signed-in account. A
sole prior account constrains that import when known. The extension retires its
local copy only after its live account policy covers the imported rules. Account
policies are scoped to the authenticated socket. Capture diagnostics report
missing-resource reasons without the original page or resource addresses. The
browser protocol includes capture privacy checks. Retained monitor files use the
authenticated image relay.

## Ownership and dependency direction

Give each invariant, state transition and runtime responsibility a single owner.
Keep dependencies directed from composition and specializations toward the
primitives and contracts they use. Shared primitives stay independent of their
consumers' host, entry point and feature policy. At the composition edge, select
implementations and connect them through small capability contracts.

Create a module for a distinct responsibility whose contract can hide meaningful
complexity. Keep closely coupled behavior with its owner. Every new module,
export and variant expands the code future changes must account for. Reuse an
existing owner and retire superseded paths when scopes and contracts align.

| Owner         | Paths / public entry                                                  | Must not know                                                            |
| ------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Composition   | `src/main.ts`, `src/cloudflare*.d.ts`, `src/monitor-assets.d.ts`      | DOM, rendering, MCP internals                                            |
| Sign-in       | `src/sign-in/`; `index.ts`                                            | Browser protocol, MCP                                                    |
| MCP           | `src/mcp/`; `index.ts`                                                | Chrome APIs, sockets, document/frame identities                          |
| Feedback      | `src/feedback/`; `index.ts` contracts, `inbox.ts` Worker binding      | OAuth grants, MCP registration, Chrome, Monitor                          |
| Stored files  | `src/stored-files/`; `index.ts` runtime, `contracts.ts` pure receipts | Browser execution, MCP registration, byte persistence                    |
| Files         | `src/files/`; `index.ts`                                              | Browser, MCP registration, storage, document contents                    |
| CLI           | `cli/`; `index.ts`                                                    | Worker internals, Firebase auth, extension DOM capture                   |
| Design tokens | `ui/tokens.css`                                                       | Component selectors, asset locations, host APIs                          |
| Evals         | `evals/`; `*/run.ts`, `*/worker/service-worker.ts`                    | Product runtime, MCP, Worker, authentication                             |
| Tests         | `tests/` (`node:test`; may import all zones)                          | Product runtime                                                          |
| Cloud monitor | `src/monitor/`; `index.ts` contracts, `store.ts` metadata             | Chrome APIs, sockets, DOM, file bytes, process execution                 |
| Bridge        | `src/browser-bridge/`; `index.ts`, `server.ts` relay                  | DOM, drawing, current views, durable file bytes                          |
| Extension     | Top-level `extension/*.ts`                                            | Worker implementation, MCP registration, drawing                         |
| Local files   | `extension/files/`; `index.ts`                                        | Authentication, sockets, page DOM, cloud persistence                     |
| Monitor UI    | `extension/agents/` (shared web and MCP App UI)                       | Browser execution APIs, process execution, credentials, persistent bytes |
| Capture       | `extension/dom-capture/`; `index.ts`                                  | Authentication, sockets, Worker runtime                                  |
| Offscreen     | `extension/offscreen/index.ts`                                        | Page DOM, rendering, browser transport                                   |
| Tooling       | `scripts/`, root configuration, `.github/`, `.agents/`, `.claude/`    | Application implementation imports                                       |

`.dependency-cruiser.mjs` enforces these imports. Serialized page functions have
only type imports because Chrome injects their bodies without module closures.
Capture may call tab-opening and page-privacy public entries, and its live
controlled-tab overlay reuses `extension/agent-pointer.ts` while the service
worker reuses `extension/agent-activity.ts` for plain operation labels. Capture
uses Offscreen's document lifecycle; Offscreen has no zone imports. Bridge and
Capture use Files' public schemas for opaque upload payloads. Bridge's
`file-uploads.ts` also uses Files to verify a prepared upload's bytes. Local
files, Monitor and the browser wire import only the pure Stored files receipt
contract. Bridge uses the Stored files runtime entry for legacy receipt cleanup.
The npm `agents` package remains the MCP server SDK; the retired local `agents/`
runtime is unrelated.

Sign-in's setup browser script uses Monitor's public enrollment status contract.
Sign-in also uses Monitor's Connected AI apps contract for the hosted Settings
response and revocation request. Composition hands the same read operation to
the embedded Monitor and delegates grant access checks to the account bridge.
The hosted monitor reuses Sign-in's browser-safe `browser-identity.ts` entry to
identify its local installation, focus a local Chrome tab via `focus-tab`, and
explicitly import legacy exclusions. The Worker serves the script built at
`dist/setup/browser.js.txt` through Sign-in. Composition serves the separately
built uninstall landing-page script and the no-login `/local-cli` enablement
page (`dist/setup/local-cli.js.txt`, sharing `ui/local-cli.css` via
`dist/setup/local-cli.css.txt`) before web sign-in. Extension's
`browser-installation.ts`, `local-cli-control.ts`, and bundled fallback page
`extension/local-cli.ts` import only Sign-in's pure `local-cli-contracts.ts`
schemas and browser-safe `local-cli-ui.ts` controller.

## Task and session identity

MCP owns native conversation extraction in `src/mcp/session.ts`. Known Codex
metadata (`x-codex-turn-metadata.thread_id`) and ChatGPT `openai/session` map to
account/issuer-scoped hashed keys. A generic `threadId` qualifies as Codex only
with a resolved Codex host (from OAuth consent or per-request clientInfo),
`x-codex-turn-metadata`, or the issuer of an already-bound session. Conflicting
concrete IDs fail before dispatch. Transport IDs, root sessions, call IDs and
agent display names alone never group conversations. Metadata is a correlation
claim, not authenticated provider identity.

`connect(task, agent?, chat_url?, parent_activity_id?)` returns a new
`activity_id` and the hosted `monitor_url` once registration is confirmed,
alongside a registration reminder that includes the parent-to-child delegation
handoff. `get_ventrilo_help({ topic? })` in `src/mcp/help.ts` serves read-only
product FAQ and focused reference guides before registration without touching
Chrome or creating Monitor activity; it keeps shared tool schemas host-neutral
and orders host-specific `chat_linking` sections at call time from the resolved
host. `get_activity({ activity_id })` reads the task receipt independently of
Chrome, including when checking a candidate ID from an uncertain registration.
For `get_activity({ activity_id, delegated_activity_id })`, the caller keeps its
own receipt and Monitor URL. The account Monitor store requires an exact
originating activity and a matching live native session. A shared session can
only read progress for exact worker IDs already mapped to that session.
Cross-session reads require an unshared originating session. The store verifies
each saved delegation edge and creation revision through the root in the same
transaction. Only a strict ancestor can request this projection. A missing,
recreated or unrelated link fails the lookup. The nested `delegated_progress`
reports the worker's status, retained request count and latest admitted
operation, request status and admission time. It carries no session, control,
note or page data and grants no execution rights. These are Monitor
relationships within the authenticated account. Native metadata alone cannot
authenticate host lineage.

`recover_activity({})` returns a receipt for an unambiguous originating task.
The internal session tracks stream membership and file admission. Ordinary
connects with an established host identity preserve the canonical stream and
historical aliases. Without host identity or an existing activity handle, a new
registration starts a new stream.

`submit_bug_report({ text })` and `submit_feature_request({ text })` use the
existing MCP OAuth account grant before activity registration. Their tool
descriptions tell the model to get explicit permission for the text, which is
handled in the host conversation. Each shared Worker has one SQLite-backed
`FeedbackInbox` named `inbox`. The inbox records text, report kind, submission
time and a domain-separated account hash. Admission and storage run in the same
synchronous transaction. It enforces a five-submission rolling minute across
both tools and caps the inbox at 10,000 reports to leave storage for account
erasure. A daily Worker Cron Trigger prunes live text after 30 days even if
submissions stop. The receipt identifies the row in Cloudflare Durable Objects
Data Studio. Personal Workers omit the inbox binding because the shared account
deletion service cannot reach their stores.

Task receipts and invitations open the saved worker's root view while it is
available. If the root was deleted, they open the surviving worker's view.

An explicit parent_activity_id creates a separate worker monitor stream under
that existing account-owned activity. Monitor owns the immutable immediate
parent, root and their creation revisions. A distinct-native worker retains its
own admission session; workers with inherited native identity can share
admission while routing through separate streams. Neither sharing a session nor
knowing a parent proves host lineage. The host still owns spawning, messages and
agent lifecycle. A returning worker recovers its activity; another explicit
child connect creates another stream. Graphs and per-session streams are bounded
at256 and depth16. A deleted or recreated parent cannot acquire a worker
silently; missing parents remain explicit and new registrations require a live
parent.

Connect accepts one natural task sentence (1–1,200 trimmed characters). Monitor
registers the stream, alias and task in one transaction. New streams start in
Working. The agent uses `update_activity` to change the task or report that it
needs help, finished or acknowledged a Stop. A request for help includes the
user's next action; `done` and `stopped` optionally accept a short `note`.
Identical updates are no-ops. Reports leave browser history, recency, pins and
chat links intact. SQLite saves new task text in the existing description column
and derives a short label for older Workers. The task projection preserves both
fields on older records when they contain distinct text, including edits during
rollback. Registration refreshes stream recency directly and records no
synthetic browser step.

The account Durable Object SQLite store owns session admission,
activity-to-stream bindings and worker relationships. Bridge's execution wire
remains the existing opaque context.thread, optional label derived from the
saved task, and checkpoint. The extension already uses that stream key to
organize newly created tabs into separate groups. These groups provide
attribution only. Actual-tab locks, current-document checks and shared capture
resources are still enforced by their owners. No native IDs, parent handles or
session tickets reach the extension.

`browsers({})` lists compatible online installations and update requirements for
the authenticated account. `tabs({ browser })` lists metadata in the selected
installation using the existing tab-list extension command, exclusion policy,
socket selection and deadline. When the extension advertises `cap:tab-states`
and Bridge forwards `details: true` on the `tabs` request (omitted for older
extensions and rollback Workers), ordinary HTTP(S) tabs that are frozen or
discarded carry an optional `state: "frozen" | "discarded"` field (`discarded`
taking precedence over `frozen`, and omitted for loaded, non-web, or redacted
tabs). These tools use no activity, conversation mapping or Monitor request.
Bridge routes the tab-list command outside task admission and carries a fixed
placeholder thread on the existing extension protocol. The extension skips tab
group setup and tab residency holds for tab lists. Page observation and browser
changes always resolve a registered activity before obtaining operations.

File tools resolve the caller's activity and persist a running request before
file work. The developer checksum tools can use an existing unambiguous
registration without an explicit ID. Completion targets the admitted request's
exact stream and ID. Task deletion or Delete all browser data cannot resurrect
rows after an admitted operation. Usable file results survive a subsequent
recording failure with an explicit attribution error.

For a root stream the monitor derives running activity across its surviving
worker graph; each worker retains its own activity scope. A finishing worker
cannot make another worker's running request appear finished. Root history reads
existing descendant records in sequence order and keeps each image's original
worker key; it creates no duplicate screenshot bytes or history rows. Task
details expose immediate parent/root availability, running request counts and
descendant counts. Worker cards retain their own metadata and backlinks.
Deleting a stream removes only its activity mappings and monitor records;
admission survives while sibling streams use it. Descendants retain their
original, revision-fenced parent relation when an ancestor is deleted or
expires. Bulk/task deletion invalidates associated tickets and activities;
Delete all browser data erases the full graph and admissions.

A root's `activityThread` names the stream whose request supplied its aggregate
activity. The hosted and embedded monitor consume the same response schemas.

Monitor UI groups workers under their root (`extension/agents/team.ts`). Home
lists a root with workers as one entry whose description names the stream that
produced its aggregate screenshot and `activityThread`'s step. A worker whose
root still exists never appears on Home, even when that root is not loaded; a
worker whose root was deleted is its own entry. Rosters list loaded workers
depth-first in registration order under their loaded immediate parents; totals
and "more" counts come from the root's workerCount, never from loaded rows. A
root's task view lists its agents: the main agent, then its loaded workers as
sub agents. The person picks one, and the player, header and Activity list show
only that agent's steps, filtered from the root's one history by image thread;
steps of workers that are not loaded play with the main agent's, so they stay
watchable. The main agent is shown first, or the sub agent that acted last when
the main agent has no steps and no active help request. The roster shows each
assignment once, counting the selected heading. Comparisons ignore repeated or
surrounding whitespace and a final period. Every agent remains selectable with
its task in its accessible name. A direct `#chat=<worker>` link shows that
worker as an ordinary task. Older links carrying `worker=` open the root. Inline
widgets add the task, a read-only roster and combined activity labeled per image
thread; unloaded threads read as unloaded workers rather than the root agent.
The monitor distinguishes an agent report from an observed browser or file
request. Silence says when work was last observed.

Registration numbers come from each worker’s creation revision, so identical
names stay distinct as pages load. A worker without a retained request or image
can show “No steps recorded” without implying a cause.

Activity-scoped MCP results merge the activity envelope into a single JSON text
block (or `[image, JSON]` on image tools, preserving `imageBlock._meta`).
`connect`, `update_activity`, `get_activity`, `recover_activity`, `open_monitor`
(with `activity_id`), pending Stops, and `controlChanged` transitions emit the
full envelope (`activity_id`, `task`, `status`, `note`, `control`, `reminder`,
and `monitor_url`/`chat_link_note` when applicable), while steady-state browser
and file calls emit a lean `{ activity_id, status }` envelope plus tool payload
(and any one-time `monitor_url`/`monitor_invitation`,
`monitor_invitation_issue`, or `monitor_issue`). `navigate_tab` nests its
receipt under `navigation` so top-level `status` unambiguously names the
activity status. Page, tab and transport errors keep the existing activity.
`recover_activity({})` looks up an existing task using the caller's host
conversation. Recovery issues one reusable alias for the exact existing stream
only when the session identifies one registered stream. A session that has
shared multiple worker streams requires an exact activity ID even after a
sibling is removed. Caller identity alone cannot distinguish a worker that has
yet to register from its parent. Recovery creates no task or request record and
leaves the saved report and history alone. Tracking rejections before dispatch
return `not_sent`; unknown or deleted activities, absent sessions and conflicts
remain explicit. Tracking RPCs retain finite deadlines with no automatic replay.
Upgrade infers earlier sharing from retained worker mappings. Old versions do
not record sharing history for mappings they already removed.

Destinations remain optional bookmarks. MCP validates an optional `chat_url`
(`https://claude.ai/chat/...`, `https://chatgpt.com/c/...` or `/g/.../c/...`,
`claude://code/continue?session=local_...`, or `codex://threads/<uuid>`) on
`connect` and `update_activity` in `chat-origin.ts`. Passing an empty, overlong,
scheme-relative or non-conversation link leaves the bookmark blank with a
`chat_link_note` without blocking task registration or updates. When a root task
connects without `chat_url` from a host whose return link lives in a local shell
environment variable (`Claude Code`, `Codex`), `connect` returns a targeted
`chat_link_note` pointing at `update_activity({ activity_id, chat_url })`;
delegated child workers omit that hint. A bare thread ID is usable for
correlation only. Automatic destinations are limited to the exact HTTPS origins
`chatgpt.com` and `claude.ai`, validated Claude Desktop Code session links, and
validated Codex thread links. Monitor applies that rule to stored automatic
links when serving cards and task details, and omits `claude://` links for
pre-v7 viewers. Manual Monitor edits, including removal, take precedence through
the existing `chat_link_edited` flag. A supported automatic destination can fill
a blank or rule-omitted bookmark on a later registration or `update_activity`
without overwriting an existing valid automatic link. Native IDs are not
credentials and anonymous IDs are never converted into URLs. Account access,
browser routing, current documents, budgets and input guards stay independent.
No companion, hook installation, new application zone or extension permission is
required. The shared chat-link form remains inside each task's action popover;
Open Chat appears on linked cards and in the task view's header. Roll out the
Worker and refresh host tool catalogs before using the new
registration/file-tool contracts. Native hosted forwarding, backlink opening and
installed session grouping require separate live evidence.

Home shows observed tasks as a grid of cards or a list and uses Claude, ChatGPT,
Antigravity, Gemini, Grok and Codex symbols on each. Normalized MCP host
identity (`AgentHost`, owned by `src/analytics/index.ts`, resolved from OAuth
consent and per-request `io.modelcontextprotocol/clientInfo`, stored in
`cloud_monitor_v1_chats.usage_client`, and sent on `activity_control=7`) drives
analytics, brand icons, Home's agent filter buckets and `Host · Display name`
attribution (collapsing matching names), while optional model-supplied `agent`
text stays display metadata (defaulting to the resolved host or `Unidentified`)
and never gates native Codex thread detection. Tasks without a resolved host
(such as historical tasks or unrecognized MCP clients) fall back to
declared-name keywords for icons and stay visibly Unidentified when undeclared.
People see three statuses, which `team.ts` derives from the agent's report
alone: a working or unreported task is Live while a request runs or for five
minutes after its last activity, then Idle; a `needs_help` report is Needs help;
`done` and `stopped` reports are Idle. The store keeps the report sufficient: a
pending Stop always stores a `stopped` report, and control is Working exactly
when the report is absent or `working` (pinned by a store test). Home groups
tasks as Needs help, Live and Idle, in that order and omitting empty groups;
archived tasks live in a separate expandable section. Each group lists pins
first, then tasks by when they last went live, latest first. Opening or
reloading the monitor seeds that time from each task's last activity; after that
only going live moves a task up, so tasks never reshuffle as they take steps,
finish, ask for help or are archived. The list shows Home's tasks as one list in
the same order, newest or oldest first, pins still first. The status filter
(All, Needs help, Live, Idle) and the agent filter apply to both layouts, and
the chosen layout is remembered per device. Every card, list row and task-view
Status cell shows the same status badge, Idle included; only a request for help
adds detail. Hovering or focusing a task that is not live replays up to 12
screenshots sampled from its newest five history pages (`replay.ts`); live tasks
crossfade to each new screenshot. Expanding or viewing archived tasks never
changes archive status. Known icon names are exact identifiers; arbitrary
strings retain their names and use neutral symbols. `extension/agents/agent.tsx`
owns presentation; `extension/agent-activity.ts` owns plain operation
descriptions and imports no application zone. The existing Monitor public entry
supplies the identity contract to MCP, Bridge and Monitor UI; no execution wire
or new zone is added. `MonitorStore` persists the target Chrome `tab` ID
(nullable nonnegative integer) on `cloud_monitor_v1_requests`—directly from
tab-targeted commands, resolved from prior `result_view` rows for view-targeted
actions, updated on `open_link` completion, and cleared when a request fails
without confirming the tab (such as missing tabs, unattempted excluded-page or
stopped-batch rejections, reply-less timeout/disconnect settlement, or startup
recovery of interrupted running requests, while retaining
`sensitive-entry-required` handoffs and confirmed attempted failures)—and
projects each stream's own latest `{ browser, tab }` (including running steps)
as `MonitorChat.focusTarget` via a partial index
(`cloud_monitor_v1_request_focus_target`) when hosted Monitor opts in via
`focus_target=1` (keeping `activity_control=8` so open Monitor tabs and embedded
MCP Apps remain compatible across Worker rollbacks, while omitting `focusTarget`
for older viewers). Hosted Monitor probes `monitor-capabilities` (falling back
to `identify-browser` with `focusTab: false` on older extensions during
Worker-first rollout, and re-probing when online browser IDs or extension
versions change) and exposes `focusTab` on `page.tsx`.
`extension/browser-installation.ts` admits `monitor-capabilities` and
`focus-tab` only from active top-level hosted Monitor documents with a
`documentId`, journals each account generation's eligible non-incognito,
non-excluded HTTP(S) `(generation, thread, tab)` tuples in
`chrome.storage.session` once Capture admits the operation under its tab lock
(or on confirmed completion via shared `tabConfirmed`, bounded at 256 entries,
skipping no-op tail writes, pruning closed tabs before evicting live entries,
failing closed on unreadable records, surviving MV3 worker restarts, and cleared
by Chrome on browser restarts and extension reloads so reused post-restart tab
IDs cannot focus unrelated pages), and validates/dispatches `focus-tab` with a
3.5-second extension deadline (under the 5-second page timeout), attempt
fencing, live URL-exclusion checks, and pre- and post-window-raise
Monitor-document and window confirmation (`missing` for closed session tabs,
`unavailable` for unverified, incognito, excluded, or non-HTTP(S) tabs, `failed`
for connection, document, deadline, or window-move failures). View chains
started on a pre-rollout Worker without stored tab IDs, and requests executed
during a rollback window before re-upgrade, self-heal on the next direct tab
command or tracked request.

The monitor HTTP client admits one complete screenshot fetch/body read at a time
per page, with at most256 metadata-only waiters. Queue waiting and each admitted
transfer have separate75-second deadlines. Queue saturation, expiry and transfer
failures stay explicit; each settled operation releases admission for the next
image. A selected timeline request precedes ordinary queued work; references
that disappear remove queued reads and abort active delivery. An active
extension file pull drains before the account relay releases its single
whole-file slot. Abort signals pass through the app bridge, Worker and Durable
Object reads; `enable_request_signal` enables incoming disconnect events at the
configured compatibility date. It never retries a rejected request or increases
the account relay's capacity. The existing reference-counted Blob URL cache owns
retention.

## Local files and background delivery

`extension/files/index.ts` owns Blob insertion and verified readback in the
owning Chrome extension profile. `database.ts` uses IndexedDB database
`ventrilo-files`, version 4, with `files` and `budget` stores. Every file holds
its receipt, Blob, required account owner and stored time. A composite metadata
index supplies file IDs, owners and times through a key cursor without loading
Blobs. The budget stores the committed payload bytes across the Chrome profile
and the profile’s storage limit. Version 4 totals the version 3 receipts in
place. One transaction updates the budget with each file insertion or removal. A
write that would exceed the limit fails before committing. Writes acknowledge
only after a strict-durability transaction commits; duplicate file IDs cannot
overwrite content. Reads validate the live account owner as well as browser/file
identity, metadata, byte count and checksum. Operations have ten-second
deadlines. Deletions commit batches of 100 so partial progress survives failure.
Quota, corrupt records, missing bytes and late completion remain explicit; no
remote-byte fallback or input replay exists.

Fresh installations use the current schema; an existing legacy v1/v2 database is
refused with an explicit reset-required error and is not silently migrated or
deleted. Database and account store resets are explicit operator/user actions.
There is no ownerless file state or compatibility path for the superseded
privacy implementation.

Shared `LocalFileReceipt` contains file UUID, owning browser UUID, basename,
MIME type, size and SHA-256. Generic files may be empty and are capped at 16
MiB; PNG screenshot ingress separately requires a nonempty PNG of at most 3 MiB.
`src/stored-files/contracts.ts` is pure. Its runtime `LocalFileStore` owns only
historical export receipt retention in the account DO SQLite database. Each
receipt carries when it was registered and, for a file made by a task's tool,
that task: deleting the task deletes its receipts, and each receipt expires by
its own age. No R2 binding, persistent cloud byte object, signing credential or
presigner remains. Existing R2 objects and old SQL fields are neither migrated
nor deleted by this source change. Historical screenshot metadata stays
readable; a legacy record without a local file receipt explicitly has
unavailable bytes.

Authenticated monitor image requests resolve an account-owned receipt, then
Bridge sends `read_file` to that exact extension. The extension validates
profile ownership, file identity, size, MIME and checksum before replying. An
in-budget lookup for an absent record returns a distinct missing-file code.
Bridge carries confirmed absence and an unavailable owning connection through
both the hosted response and private embedded app metadata. Absent receipts and
other unsuccessful reads keep their generic error. This internal read has no
activity context, page input or new capture. Existing WebSocket response chunks
carry a temporary whole-file base64 reply: a 16-MiB file is roughly 22.4 million
base64 characters within the existing 32-MiB response-character cap. The Worker
checks the exact receipt, canonical encoding, size and SHA-256 before streaming
binary HTTP chunks. Only one whole-file acquisition is active per account;
bounded metadata-only admission can wait for it. This caps individual files and
concurrent whole-file acquisitions, not the aggregate memory cost of their
temporary representations. Offline, disconnected, missing or invalid owner bytes
fail explicitly; no other profile or historical R2 object is selected.

The Bridge wire contract owns `responseImage`, which locates the image in a
direct or nested page result. The extension stamps timings on its validated
outgoing copy. Monitor uses the same image to identify the supplied view.

## Tab lifecycle

`navigate_tab` changes the URL on the specified ordinary HTTP(S) tab using
`chrome.tabs.update`. Capture holds the tab lock and retires its action view at
dispatch. Its private `navigation.ts` owns the native request and 4,500 ms
landing observation (`navigationBudgetMs`, inside Capture's 15-second budget and
Bridge's 60-second deadline). The service worker can import only Capture’s
public entry for this operation. An `observed` receipt requires a matching
top-frame transition and active current document/URL check, exposing its HTTP(S)
origin and path. A confirmed landing on a different HTTP(S) destination after
`excludedPage` checks returns `redirected` with its sanitized origin and path
when the request carries `details: true` (gated by Bridge per request via the
socket's `cap:navigate-tab-details` tag so older extensions and rollback Workers
stay compatible). Requests that time out or cannot confirm landing return
`requested` with `loading_state` and `reason` (without leaking excluded or
non-HTTP(S) URLs), and omit those details for rollback Workers. A rejected
Chrome landing check preserves the failure and the acknowledged input status.
The update changes only the URL. Chrome owns native leave-page prompts and can
surface their tab. Like close, replacing a pre-existing or user-owned tab
requires explicit user approval at the caller.

`reload_tab` reloads an ordinary non-incognito, non-excluded HTTP(S) tab via
`chrome.tabs.reload` without activating it or stealing focus, including tabs
that the browser has discarded (`discarded: true`) or frozen/put to sleep in the
background (`frozen: true`). Loaded unfrozen tabs still run `readFrame` first to
confirm a new top `documentId` after reload. Frozen tabs skip pre-reload script
injection, probe `chrome.webNavigation.getFrame` within the frame-answer budget
to enforce exclusions and capture the prior `documentId` when available, and
discarded tabs skip both. After reload completes (within the 20-second reload
wait), Capture verifies the tab is neither discarded nor frozen (failing
explicitly without circular advice if a browser kept it frozen, such as inside a
collapsed tab group), confirms a live top document via `readFrame` (and a
changed `documentId` when a prior one was observed), mounts the live overlay if
previously skipped, and captures the fresh page. Other observation and action
calls continue to reject frozen and discarded tabs through `readFrame` with
explicit recovery guidance (`reload_tab` when losing in-memory state and scroll
position is acceptable, or asking the user to select the tab in the browser).

`extension/tab-residency.ts` keeps eligible non-incognito, non-excluded HTTP(S)
tabs used or created by an active cloud task non-discardable
(`chrome.tabs.update(tab, { autoDiscardable: false })`) without stealing focus,
extending the lease for all tabs held by a thread whenever that thread holds or
re-holds an active tab (skipping new holds on already-discarded or frozen tabs).
It preserves tabs that already had `autoDiscardable: false`, persists its
bounded 128-tab ledger in `chrome.storage.session` (hydrating valid entries
individually with unknown-key tolerance so corrupt or additive records never
strand held tabs or pending alarms, and rolling back `autoDiscardable: true` if
persistence fails), and restores `autoDiscardable: true` only on tabs it
flipped—on a 5-minute `chrome.alarms` idle threshold (matching Monitor's Live ->
Idle threshold), task Stop, disconnect, private-entry pause, exclusion-policy
updates, navigation to an excluded/non-HTTP(S) URL (committed or pending), or
minimum-deadline budget eviction—retaining any tab whose restore call fails
transiently (for example, while a tab is being dragged) in the session ledger
with bounded exponential-backoff alarm retries (up to 6 retries) until Chrome
confirms restoration or tab closure, while forgetting closed tabs and verified
external `autoDiscardable: true` overrides. Remaining limits: (1)
`autoDiscardable: false` prevents automatic discarding (such as Memory Saver),
while whether it also prevents Chromium tab freezing or Edge Sleeping Tabs is
separate browser policy and remains unverified live; (2) like the extension's
other session tab ledgers (`browser-installation.ts`, `agent-tab-groups.ts`,
`live-overlay.ts`, `page-privacy.ts`), Chrome clears `chrome.storage.session` on
extension reload/update rather than risking recycled tab IDs in
`chrome.storage.local`, so tabs held across an active extension update remain
non-discardable until closed or browser restart.

A tab a task opens loads its media before it is shown, muted and not playing
until then (`dom-capture/background-media.ts`). The composition passes each tab
`openLink` creates, including a click's relayed tabs, to `loadMediaWhileHidden`.
It mutes the tab, then plays a silent stream in each document the tab loads
while hidden: a detached, muted video of a two-pixel canvas stream in the
document's isolated world, released at once and never in the page's DOM. Chrome
then stops holding that frame's media loads (Video frames, below). Without the
mute nothing is played. When the tab is first shown, the mute is lifted if it is
still this extension's.

Media that loads waits for the tab to be shown before it plays. Chrome does this
itself for muted autoplay in a hidden tab: a video with the `autoplay` attribute
does not start, a muted `play()` from script is paused at once, and Chrome
starts both when the tab is shown. Playback with sound, where Chrome lets the
page autoplay it, is not covered by that and would run on unseen and unheard. So
the function that plays the stream also pauses, in its document, each video or
audio element as it begins to play (its `playing` event, heard on the window in
the capture phase, ahead of the page's listeners in the document, or one found
playing when the function arrives), and starts those it paused again when the
document is first shown, wherever the page has moved them since, unless they are
playing again or are no longer in a shown document. It tells a media element by
its name, since one the page moved in from another document keeps that
document's constructor. From then on the document's media is the page's own. A
document reached twice, by the tab's adoption and a navigation event, is held
once. The page sees a pause and a later play, as from its controls. An element
is paused at most three times; a page that starts it again each time is left to
play. A task's own click that starts such media is paused the same way, and a
fourth start plays: playing a video in a tab that was never shown is not an
operation Capture offers. To scrub a video without playback,
`seek_video(view, x, y, seconds)` sets the `currentTime` of one pictured
`<video>` at `(x, y)` (piercing transparent or translucent player overlays while
rejecting opaque covers such as thumbnails or dialogs, and enforcing Capture's
standard current-view, layer, ancestor-frame and unavailable-region guards),
waits for `seeked` within a 5-second sub-budget inside the 15-second operation
envelope, leaves playback state untouched, and returns a fresh page image
alongside numeric `video.duration` and actual resulting `video.current_time`.
Two companion tools support multi-step video understanding without repeated
full-page captures: `inspect_video(view, x, y)` reads metadata (`covered`,
`buffered`, `seekable`, dimensions, state), chapters, and subtitle, caption, or
`#xywh` thumbnail tracks without mutating playback or invalidating the current
view (temporarily loading disabled `<track>` elements in `hidden` mode and
restoring their original mode, and when native `<track>` cues are absent,
discovering and parsing page-fetched WebVTT, SRT, TTML, and HLS `.m3u8` subtitle
resources observed by `document-loads.ts` via `video.ts` and
`video-subtitles.ts` under strict size, CORS, CSP-refusal, and segment budgets);
`sample_video(view, x, y, ...)` captures 1–16 timestamped tiles into one cropped
contact-sheet PNG (using live video frames, a detached CORS or hidden-tab
decoder, or explicit `source="thumbnails"` WebVTT `#xywh` sprite sheets) while
isolating per-tile timeouts, reporting explicit `input` mutation status, and
restoring the prior playback time. All three tools route through the unified
`videoTarget` point resolver and enforce exact `<video>` identity, captured/live
bounds, unavailable-region, ancestor-frame, and opaque-cover checks
(`seek_video` checks both captured and live layer paint; `sample_video` checks
live opaque covers while tolerating translucent control-bar fade churn;
`inspect_video` reports `covered` without mutating playback). Videos without
loaded metadata (including `preload="none"` players that have not started
loading) fail explicitly without mutating the page, reporting `video-loading`
when still loading rather than unsupported. Bridge gates all three video
commands on the extension's `video-tools` capability so older extensions receive
a clean `unsupported-browser-capability` error before dispatch. Document-wide
external subtitle discovery runs only when the document (including open shadow
roots and closed-shadow target detection) contains a single `<video>` element
(preventing cross-player misattribution on multi-video pages), enforces page CSP
refusals via `document-loads.ts`'s separate `connectRefused` filter (failing
closed on pre-update tabs whose load recorder did not track `connect-src`),
rejects HTTP downgrades and uninspected redirects (`redirect: 'error'`) on
isolated-world subtitle and sprite fetches, aligns HLS WebVTT `X-TIMESTAMP-MAP`
headers relative to the playlist's first mapped segment (without demuxing video
`PTS_0`), and relies on URL extensions on Chrome 142–147 where
`PerformanceResourceTiming.contentType` is unavailable. For videos inside child
iframes, `sample_video` validates ancestor frame geometry and opaque covers
before starting the in-frame sampling pass and atomically reconfirms document
and ancestor exclusions via `getAllFrames` before returning observations, but
does not re-check parent frame geometry between individual in-frame seeks.
Pseudo-element covers (`::before`/`::after`) have no separate DOM geometry and
are not independently classified. A start Chrome refuses when the document is
shown leaves the element paused and is logged in the page's console. Media the
document's events do not reach is not paused: an element inside a shadow tree or
outside the DOM. Nor is media in a document the function did not reach: an
excluded page, or one that committed while the exclusions were unknown. A page's
own capturing listener on the window, added before the function arrives, can
stop either event first; its media is then not paused, or stays paused when the
tab is shown. An element the page had paused again by its own choice is started
when shown all the same; the two pauses cannot be told apart.

Only pages Capture would draw are played in. An excluded page is not, nor is any
frame of a tab whose top document is excluded, nor a visible document or one
that is not HTTP(S). And nothing is until the account's page exclusions are
known: this is the one place Capture acts on a page outside a request, so a
worker that has just started, or has lost its connection, plays nothing until
the connection brings the exclusions back. The documents that commit meanwhile
keep their media held.

Chrome's own record of the mute (`mutedInfo` naming this extension) is the only
state: a tab it names that is not showing is one of these tabs. The listeners
are registered at worker start and ask Chrome about the tab on each activation
and, while the exclusions are known, on each committed document. So a restarted
worker unmutes a tab that is shown and serves the same tabs again once it has
reconnected, and a worker that starts unmutes any tab shown while none ran. A
person who changes the mute takes the tab out of this mechanism: nothing more is
played there and their choice is kept. The documents already reached go on
holding their media until the tab is shown, as Chrome alone holds a never-shown
tab's media whatever its mute. “Shown” is the tab becoming its window's active
tab; a window that is minimized or covered is not told apart. If the extension
is disabled or removed, the tabs it muted stay muted until the person unmutes
them. The two listeners receive every tab's events, so a worker that is not
connected starts on a navigation or tab switch where it used to start on alarms
and closed tabs.

The stream takes about 30 to 40 ms to start, so a player in the initial HTML of
the tab's first page is usually created first and stays held: a file source is
then decoded by Capture and a script-fed one is marked. Media that loads uses
the network as in a shown tab: a player that is held, or that never started,
buffers as a paused player does, and one the hold does not reach or no longer
pauses streams as it plays. Tabs a task did not open are neither muted nor
played in, and their media is not paused. This relies on Chrome behavior
observed on Chrome for Testing 153, 155, 157, 158 and 160 (headless, and 157
headed), not on a documented contract; where it does not hold, the videos are
marked instead. The pause, and Chrome's own hold of muted autoplay, were
observed on 155 to 160, headless, with sound autoplay allowed by a flag; a site
Chrome allows by its media engagement score or by policy was not run.

`extension/agent-tab-groups.ts` groups only tabs created by a task's tools, one
group per source window. The exact task callback owns each new tab; existing
tabs are never adopted. A reported task label or a neutral Ventrilo label names
the group. Task IDs do not establish completion: neither silence, results nor
disconnection retire a task or close its tabs. MCP instructions ask agents to
close unneeded task-created tabs with `close_tabs`.

Group mutation keeps its eight-second budget and serializes late effects. At
most 128 group containers and 256 task identities are retained. Exact group IDs
are journaled in `chrome.storage.session` for bounded ungrouping after a
service-worker restart; this never grants permission to close tabs. Browser
restart/reload recovery is not guaranteed. There is no native terminal event,
monitor command or cross-profile retirement channel.

Capture owns document-runtime build identity and retirement in
`dom-capture/build.ts` and `lifecycle.ts`, exposed only through its `index.ts`
entry. Tooling hashes the injected runtime sources, including
`dom-capture/page-entry.ts`, which installs `ventriloPage` and
`ventriloPageBuild` once per document in ISOLATED (bundling `page.ts`,
`video.ts`, `video-subtitles.ts`, and `text.ts`) so subsequent `sourceCommand`
calls run through a small shim without re-serializing `inspectDocument`.
Similarly, `schedule()` fast-paths against the document-start scheduler already
installed on `window`, and `snapshotDocument()` calls `takeSnapshot`
optimistically before injecting `dom-capture/snapshot.js` on miss. The
document-start scheduler has an independent source identity, shared by the
worker and bootstrap. An unchanged scheduler can reuse the live callbacks and
observers held by the page. Serialized functions receive their build as an
explicit argument. They must not close over module variables. A different or
retired scheduler requires a refresh when an operation needs it. Installing over
it would strand page-held callbacks and observer references. Its disposer is
idempotent, removes its named visibility listener and restores only descriptors
it still owns. Native animation callbacks and native resize observers keep
serving the application through retired wrappers.

Capture also owns the subtle live controlled-tab indicator and persistent
Ventrilo cursor (`dom-capture/live-overlay.ts` and the bundled IIFE
`dom-capture/live-overlay-page.ts`, built to `dom-capture/live-overlay-page.js`
and hashed with `extension/agent-pointer.ts` into `contentRuntimeBuild`). It
mounts in the top HTML document's isolated world on an unbranded native `<div>`
host (so the page's custom-element registry cannot claim it, with zero
`data-ventrilo-*` attributes, waiting until `DOMContentLoaded` when injected
while `document.readyState === 'loading'` so HTML parsing is never interleaved)
with a closed Shadow DOM and adopted stylesheet
(`position: fixed; inset: 0; contain: layout style; pointer-events: none !important; z-index: 2147483647`,
hidden in `@media print`). The host, hairline frame, pill body, and cursor layer
remain `pointer-events: none !important` (with `aria-hidden="true"` on the
decorative layers), while only the compact `<button type="button">` (`Stop`)
inside the top-center pill enables `pointer-events: auto` so clicks and hovers
pass through the rest of the pill to page headers beneath it. Bubbling pointer,
touch, mouse, contextmenu, wheel, focus, and keyboard events on the button stop
propagation before crossing into page document listeners (capture-phase page
listeners still precede the target). It renders a soft viewport-edge violet
frame, pulsing violet dot (only under `prefers-reduced-motion: no-preference`),
`Ventrilo · <operation>`, `Stop`, and the shared Ventrilo SVG pointer from
`extension/agent-pointer.ts`. Capture admits the overlay and assigns its owning
`thread` (`request.context.thread`) and per-tab ownership token inside the tab
lock (`exclusively`) after privacy checks pass so a queued command never claims
the pill or cursor ahead of the active command; cursor updates check the owning
thread as well as the pictured top-document ID. Clicking `Stop` requires a
trusted event (`event.isTrusted`) and sends `ventrilo-live-overlay-stop` with
that token to the service worker, which validates the schema (Zod), active
top-frame non-incognito sender, and matching ownership token before posting the
owning `thread` over the authenticated browser producer route
(`POST /monitor/stop-task` with `X-Ventrilo-Connection`, requiring
`Origin === EXTENSION_ORIGIN`). `AccountBridge` invokes the same `MonitorStore`
activity-control Stop path as Monitor's `Stop task` button—marking the task
family Stopped with a `stop_id`, rejecting subsequent MCP work, recording
completed-task usage, and notifying Monitor viewers immediately. The pill
suspends its local idle timer and keeps the button `aria-busy` / `aria-disabled`
while waiting for cloud confirmation; once confirmed, the extension clears the
live overlay across all tabs belonging to the stopped task family (persisting
deferred teardown in session storage before dropping tracking and retiring it
only after Chrome confirms removal or document destruction so frozen tabs and
MV3 service-worker restarts finish cleanup; to resume, the user returns to their
AI chat). On older Workers that lack `POST /monitor/stop-task` (HTTP `405`),
inline Stop marks itself unavailable (`Stop unavailable here — use Monitor`) and
hides the button without advertising a broken retry while existing operations
keep working; on transient or offline failures it never invents success, re-arms
the idle timer, and surfaces `Couldn't stop — check Monitor` in the pill and its
`role="status"` live region before re-enabling the button while activity time
remains. Before a coordinate action the cursor rests in a default upper-right
viewport position; during coordinate actions (`click`, `write`, `write_fields`,
`click_points`, `run_steps`, `scroll`, `upload_file`, `press_key`,
`click_sequence`) it animates with `pointerMotion` bound to the pictured
top-document ID and owning thread (or moves instantly under
`prefers-reduced-motion: reduce`) and remains parked at its last viewport
coordinate, re-clamping live on `window` resize. Capture enforces a strict,
unspoofable capture-exclusion invariant using exact isolated-world object
identity (`window.ventriloLiveOverlay.owns(node)`, `containsSelection`, and
`setHiddenForFind` rather than any page-writable DOM attribute): image snapshots
(`snapshot/serialize.ts` replacing only the owned host with an inert hidden
`<div>` placeholder so structural selectors like `html > body:last-child` match
live geometry without rendering overlay shadow DOM or content,
`snapshot/layout.ts` including focus collection, `snapshot/media.ts`), text
extraction (`text.ts`), and element measurement / layer validation / frame
discovery / nested-shadow hit-testing / caret placement
(`caretPositionFromPoint`) / focus lookup / `find_text` (`page.ts`,
synchronously hiding only the owned overlay host while native `window.find` or
obstructed `caretPositionFromPoint` executes and restoring it in `finally`) skip
only the controller's own host node and shadow selection so page or ad scripts
cannot hide overlays or cross-origin frames, and teardown detaches only that
owned node reference first. The overlay never injects on or tracks excluded
pages, private-entry paused tabs, non-HTTP(S) pages, or incognito tabs, and
recognizes non-HTML documents without re-injecting its bundle on later updates.
All overlay updates are isolated, epoch- and policy-fenced (tracking before
script dispatch so timed-out or in-flight installs, evicted entries past 128
tabs, and frozen tabs on resume all complete teardown cleanly), and non-blocking
so overlay or teardown failures never fail or delay browser commands. Top-level
`webNavigation.onCommitted` restores the overlay across same-tab navigations
(preserving the remaining inactivity budget, owning `thread`, and ownership
token) and mounts it on newly opened Ventrilo tabs once an eligible document
commits (surviving superseded redirect commits and dropping tracking without
injecting on excluded or non-HTTP(S) destinations); `onHistoryStateUpdated` and
`onReferenceFragmentUpdated` dispose the overlay immediately if an SPA
transitions onto an excluded route in the same document. It tears down
automatically after 5 minutes without activity (matching Monitor's Live → Idle
threshold), on explicit clear (confirmed Stop, WebSocket disconnect, tab close,
sensitive-entry pause, or newly excluded tab), on trusted `pagehide`, and during
`retireIsolatedRuntime` on extension update (isolated so overlay teardown errors
never require a page refresh). Remaining platform limits: Chrome MV3 offers no
non-DOM viewport drawing API without `debugger` permission, so attaching a
`<div>` host to `<html>` is observable to page scripts and session-replay tools,
can trigger hydration mismatches on React 18 apps that hydrate the full
`document` (`hydrateRoot(document, …)`) because React 18 typically validates
`<html>` children asynchronously after `DOMContentLoaded` (unverified live), and
a hostile page the agent is already visiting can reposition or cloak the host
`<div>` to attract a trusted click on one-click Stop (fail-closed task
termination only, with no data loss or privilege escalation); native top-layer
`<dialog>`, `[popover]`, and fullscreen elements paint above
`z-index: 2147483647`; rolling back to or loading a pre-overlay extension build
while an overlay is already mounted leaves the old overlay bounded by its own
5-minute idle timer (where older capture does not recognize it until expiry);
and to preserve compatibility with strict browser protocol `4` without pushing
new socket messages or fields to shipped extensions, pressing Stop in Monitor or
from another Chrome profile stops the task family in the cloud immediately while
other profiles' overlays clear on disconnect or after the 5-minute idle timeout,
an already-dispatched WebSocket command arriving after HTTP Stop settles can
briefly re-mount its overlay, and a leftover pill for a resumed or
deleted-and-recreated same-ID thread could target that thread if clicked within
its remaining idle window.

Extension's `content-lifecycle.ts` may know only Chrome events and Capture's
public retirement operation, not rendering, input, authentication, agent or
transport internals. It performs one finite update-time sweep, without polling,
page activation or navigation: at most 128 tabs and a shared twenty-second
deadline, with at most two seconds for each tab's acknowledgement. Capture
retires ISOLATED helpers and transient MAIN state against the same document IDs.
Failed retirements remain explicit per document. Cleanup requires a known build
owner and a valid teardown method. Late injection cannot be cancelled, so
injected retirement checks its deadline before changing state and no second
world is dispatched after expiry. If an observation or search is rejected at
entry by the isolated helper build guard, Capture can hand off that exact
document within the operation budget and start the operation once. No stale
action is replayed. The toolbar reports the connection and sweep details remain
in the extension console. Capture reads its window state (build markers,
retained captures, leases, sessions) only as own properties of the window it
installed them on, since a named page element
(`<div id="ventriloMeasuredPage">`) makes the same name resolve on `window` in
either world.

Capture's operation controllers retain their own IDs, build fences and cleanup.
Popup relays and observations autonomously expire under the original
fifteen-second budget; ordinary retained captures expire after 120 seconds, with
the existing shorter batch lease preserved. Cleanup runs when the renderer can
execute; frozen or throttled pages may delay timer callbacks. Capture, find and
upload revalidate build/owner after awaits and before publication or input,
preventing cooperative retired work from resuming. Native operations already
dispatched may still settle. Unknown capture ownership requires a page reload.

Extension's `tab-links.ts` owns native tab opening and closing, using only
Bridge's public contracts and Chrome APIs. `open_link` accepts `url` without
`tab` (opening in the task's active non-incognito tab-group window via
`preferredAgentWindow`, or falling back to the last-focused regular Chrome
window and failing with `no-browser-window` when none exist) while requiring
`tab` with `link_ref`. Bridge reads `capabilities` from the WebSocket upgrade
query into `cap:` socket tags without altering `connectionSchema`, rejecting
tab-less `open_link` pre-dispatch (`unsupported-browser-capability`,
`input: not_sent`) for older extensions. `close_tabs(browser, tabs)` accepts
1–100 unique IDs, including a one-element array for a single tab. Extension
validates each live, non-incognito HTTP(S) target, then sends all valid IDs in
one `chrome.tabs.remove` call. Invalid targets get `not_sent` without blocking
valid ones. Results preserve input order, with per-tab `closed`, `not_sent` or
`unknown` status and errors for failures. Native bulk success confirms all sent
targets; native failure preserves uncertainty for every sent target because
removal can be partial. No removal is replayed. MCP marks incomplete batches as
errors while retaining every outcome. Before validating, it waits up to five
seconds for monitor captures still pending on its targets, not for their
recording, inside Bridge's ten-second deadline. A capture still waiting or
running then fails explicitly when its tab closes. The operation does not
produce a screenshot or a capture expectation for a removed document. Capture's
current-view checks reject a closed tab; capture cache lifetime is unchanged.

Bridge owns the typed input/result and ten-second command deadline. MCP exposes
the tool as destructive and explicitly instructs agents to obtain user approval
before closing user-owned or pre-existing tabs. MCP instructions encourage
tracking created tab IDs, closing unneeded task-created tabs during work and
before the final response, preserving requested result tabs, and retaining
findings/source links first. At the user's explicit KISS direction, approval is
an agent instruction and host policy, not an extension ownership registry or
bespoke confirmation workflow. Cancellation, crashes and failed cleanup cannot
guarantee removal.

## Task execution control

Monitor's control language is Working and Stopped; people see Live, Idle or
Needs help (see Home above). A `needs_help` or `done` report sets the reporting
activity's control to Stopped and keeps the report. **Stop task** marks the
active task family Stopped and records an abort keyed to the root's creation
revision. The account bridge blocks new browser and file work while the
activity's abort is pending. Each active family member receives the same
`stop_id`, acknowledges its delivery with `update_activity`, and ends the turn.
Each acknowledgment clears its member's delivery and can record a note. The host
owns turn termination. If a host ends without reporting and without another
Ventrilo tool response, the next tool response can still carry the pending
abort.

Already-admitted work keeps its actual receipt. The next request in the
originating chat can use the same activity, conversation, and history. Admission
of work or an explicit Working report sets that activity Working. Other family
members keep their own status. Monitor can still issue Stop while a worker is
Working, and the next Stop gets its own acknowledgment ID. Each Stop advances
the family's work revision. A pre-Stop request that settles after its activity
acknowledges still gets guidance to end its turn.

Hosted and embedded Monitor controls use the same account operation and send the
viewer generation with the task's creation revision. Version 4 uses Stopped in
its snapshots. Earlier viewers receive their existing state shape. Existing user
holds remain Stopped. The store reads a legacy agent pause report as a `stopped`
report that keeps its note, so the agent receives it as a stopped note with no
Stop to acknowledge.

## Cloud monitor

`src/monitor` owns durable task/activity metadata, visibility and screenshot
indexes in the account's `AccountBridge` Durable Object SQLite database.
Screenshot bytes belong to Local files in the original extension profile. The
hosted monitor observes tasks from all browsers connected to the authenticated
account, even when opened on another machine. It requires no local companion or
native process. The owning extension must be online to retrieve its files.

A tool's completion status and the captured document's HTTP status are
independent. The top document's isolated capture helper reads Navigation Timing
when the navigation URL matches the observation URL. It omits missing or opaque
status and skips child frames. No extra request or permission is needed. The
bridge opts a command into `page_status` only when the calling Worker sends
`X-Ventrilo-Page-Status: 1` on its private `/command` request and the browser
advertises `page-status`. Only then can its page results and screenshot receipts
carry `response_status`. Asynchronous screenshot uploads put that number in the
query so an older bridge can still accept the strict receipt body after
rollback. Older Workers and native clients retain their existing wire shape. A
nullable image column keeps this evidence with the observed frame. History
exposes it only to viewers asking for `page_status=1`. A challenge needs
independent evidence from the page. No title or response code alone identifies a
bot check.

The hosted monitor owns a separate change socket. The account bridge binds it to
the authenticated browser session's hash and expiry before accepting it. Session
revocation and the account alarm close affected viewers, and each change
notification checks session validity before sending. A viewer attachment from an
earlier Worker without a session ends when the bridge next wakes. The socket
uses the Durable Object's automatic `ping`/`pong` response and refreshes its
snapshot when the socket is re-established.

Bounded viewer retries resume against the same account data generation. Before
the first ready message, a retry may join an existing authenticated store
without creating one. A viewer with a known generation that missed a deletion
close can neither initialize a new store by reconnecting nor read or mutate a
replacement store. The bridge checks the viewer generation before initializing
account data and revalidates before applying an awaited write. A stale viewer
ends and clears its display. Heartbeat checks also retire a closing viewer whose
native close event stalls. The embedded monitor keeps its authenticated host RPC
transport.

A tool activity is running, completed, failed or unknown; this is the
operation's state, never inferred chat/task completion. An admitted capture is
pending, published, unavailable or failed. Extension first commits a PNG
locally, then publishes only its receipt, bounded title and URL against the
stored request ID. Producer Origin, unpredictable live socket token and admitted
account/browser ownership are checked. Admission sequence selects the latest
image so late publication cannot move Live backward. Unavailable captures
preserve the last valid screenshot; local persistence and metadata failures
remain explicit. The ordinary tool result is delivered before independent
monitor observation, so a recording failure never replays input or discards a
usable result.

A result that carries its own page image is recorded directly. Any other request
with a tab target, including `open_link` and text `see_page`, gets a background
capture of that tab (`extension/monitor-captures.ts`). Every admitted capture
runs: a later request never cancels it. Captures of one tab run in admission
order, with at most 24 captures pending across all tabs. Different tabs wait for
their pages independently. Up to four ready tabs prepare captures concurrently.
Only one monitor draw at a time enters the renderer queue
(`dom-capture/monitor-queue.ts`), so background observation takes at most one of
the shared offscreen document's eight reservations. Each capture has its own
15-second envelope from when it starts, which covers waiting for its tab to
report its page loaded, for preparation and render slots and for the tab. If an
agent waits 4.6 seconds for the same tab, the monitor stops preparing pending
draws and restores its leases. Active work and slow cleanup can still exhaust
the five-second wait. Readiness is not rechecked after those waits. The image
must show one top document, checked by document identity rather than tab status.
Recording runs after the capture and does not hold the tab's later captures. A
capture can therefore show the tab after a later operation that ran before it
took the tab. A capture that fails publishes no step and is recorded only as the
task's capture issue. Capture and storage issues are diagnostics: they stay in
task metadata (`/monitor/state`) and the extension log. The Monitor uses the
image receipt's exact browser identity, the owner's access and live presence,
and typed image responses from the Bridge. It skips unavailable owners and
resumes reads on a newer online sighting or a new grant. The Bridge rechecks the
current receipt and owner's grant after a queued wait and before it starts
delivering verified bytes. A missing receipt and an owner-confirmed missing file
are distinct. The viewer retains the last reported presence through its own
reconnect. Its bounded cache can retain loaded screenshots and confirmed local
file misses. Transfer and decode failures become local image state. Current
hosted and embedded clients opt in to the browser default name and removal
provenance on snapshot reads, task deletions and browser renames. Already-open
viewers receive the original browser shape. Denied image reads use a distinct
response from a stale viewer so losing access to one installation leaves the
Monitor session usable.

The one-time `v3-delete-prelaunch-data` Wrangler migration deleted the retired
`BrowserBridge` class and its prelaunch account data. Production completed it on
2026-11-17 and stores account data under `AccountBridge`. A developer Worker
that still needs the reset follows the two-deploy procedure in README
("Developer Workers"). The operator deleted both retired private R2 buckets on
2026-12-02.

Shared development uses `src/development/main.ts` to expose only its active
Worker entrypoints. Its `DevelopmentAccountBridge` runs the same code as the
`AccountBridge` used by the other environments. The shared-development migration
retires the old `AccountBridge` namespace on the former production Worker.

`extension/agents/` builds into `dist/monitor`; Composition serves its HTML,
script and CSS after Ventrilo sign-in. `ui/tokens.css` owns shared semantic
colors and spacing, radius and type scales. The build packages it with extension
consent, inlines it into Worker sign-in/setup pages, and includes it in both
monitor outputs, preceded by `@font-face` rules that embed the sign-in Worker's
`src/sign-in/assets/` Inter as `data:` URIs because the ChatGPT app may load no
font files. Other standalone pages follow the browser's preferred color scheme.
The monitor follows the Appearance choice; System uses the browser's preference,
or the host's scheme when the embedded monitor provides one. Captured images
keep their original appearance. Agent SVG symbols are inline. React's state
owner loads paged task details and history; `images.ts` owns bounded transient
Blob URLs, releasing them when task views unmount or bulk deletion tears down
the page. Grid cards keep a reference to their last ready image while the
replacement loads; explicit null/failed images do not retain it. Card creation
revisions fence deleted and recreated tasks. Per-card badges show the reported
task state separately from observed steps; no transient aggregate row changes
the grid's vertical position.

The task view is one page (`watch.tsx`): All tasks, the player, a header with
the task's actions and run details, and the Activity list, which is a right
column when the page's container is at least 1100px wide and otherwise sits
under the header. `usePlayback` in `tape.tsx` owns one position that the player
and `activity-list.tsx` share; `player.ts` holds its pure rules. It follows the
newest step, holds a step the person picks, replays about one step per second (a
Live task rejoins the newest step; any other replays from the start) or pauses,
and only an explicit pause dims the picture. Play/Pause and the empty-state text
key on the Live status, so a quiet working task acts like any Idle task until
its next step makes it Live. Jump to Current appears whenever the player holds
an earlier step, whatever the status. The player's badge shows only the task's
status label with that status badge's look; only Live's dot pulses, and only
while following. The static row shows Agent, Role, Status and Activity, omitting
Role for solo tasks. The help card, tab action and status announcement follow
the selected agent. A step's title and caption are the agent's `caption_title`
and `caption`, otherwise plain operation words with the page title or host. An
attachment step's caption always starts with the attached file's name and size,
before the agent's words. Its SHA-256 is kept on the history entry rather than
shown, because a hover tooltip cannot carry a value people may need to copy. The
caption sits in a fixed-height docked bar below the 16:9 screenshot frame (in
both normal and maximized modes) so it never covers captured pixels or shifts
controls, with a keyboard- and touch-operable overlay when truncated; together
with the image's alt text it describes the screenshot on screen, never one still
loading (except while live-following an in-flight action, when the docked bar
names the in-flight operation). A new screenshot fades in over the one it
replaces at the same pace as Home's previews. Screenshots contain-fit in a dark
16:9 stage. The web view reserves room for the title and lets details scroll
below it. On wide screens the replay grows to 1920px and Activity stays beside
it as the page scrolls. Embedded views retain their compact sizing. The progress
bar has one point per step, from the first at its start to the newest at its
end, and a hovered point's thumbnail sits centered over it. Maximize puts the
player in the top layer as a manual popover and hides the rest of the page. With
focus in the player, F toggles maximize and K toggles playback. Each Escape
press dismisses one layer, starting with the expanded caption, then maximize,
then the task. The Activity list fetches thumbnails only near view and scrolls
itself only while the current row was visible, unless the step-name pill asks to
reveal a row. History pages up to 600 steps. Older steps remain explicitly
unloaded and the list says so. Agent declarations label task cards and do not
establish identity or authority.

Opening Call history requests a separate page of up to 60 retained requests for
the selected agent (`/monitor/history?calls=1`). The log includes calls without
images, orders by admission sequence, and labels the time Monitor received each
screenshot separately. The extension supplies a fixed `capture_reason` query
code for unavailable observations. Only validated categories stay with the
request until eviction or deletion. Raw diagnostics stay out of the log. No
report means the cause is unknown. Neither missing frames nor calls without a
capture target create playback steps. Older Workers returning image history
leave the call log explicitly unavailable.

The player draws where the agent acted next. Bridge's `action.ts` reads two
facts from the validated wire messages: the pictured points a request sends
input to (`click`, `scroll`, `write`, `upload_file`, `click_points`,
`write_fields` and a pictured first `click_sequence` target; never written text,
file bytes or named targets), and the action view a successful image result
supplies. The store keeps both in `cloud_monitor_v1_actions`, keyed by request
ID, and returns them on each history entry with the request's final status. The
MCP catalog requires `caption_title` and `caption` on every tab tool. A
stateless call does not identify the catalog cached by its host. The MCP input
validator still accepts omissions and checks all supplied values. The request
row keeps the labels it receives, and for `upload_file` the file's name, size
and SHA-256 as `attached_file`, taken from the dispatched command whatever its
outcome; each image of that request reports them (null for older rows,
uncaptioned calls and other operations). Monitor hides completion and Stop notes
for every viewer without changing stored reports. Version 10 still accepts older
responses with completion notes. Viewers declare version 9 to receive
`failedFrom` on recorded actions (the first point index where a failed request
or early-stopped batch did not complete), version 6 for `attached_file`, and
version 5 for step captions; earlier viewers receive entries without the fields
their version predates because already-open viewers validate entries strictly,
and the bridge removes captions before sending the command, so the extension
protocol is unchanged. A batch that stops early answers successfully but is
recorded as failed with `failedFrom` derived from the earliest non-sent input
receipt (or `points.length` when every pictured input was sent — including
single-point failures whose `failure.action.status` is `succeeded` — and a later
non-pictured step or post-action capture failed), so the monitor never shows it
as completed, rings only the failing target point(s), limits replay pointer and
focus rings to the confirmed-sent prefix, and labels partial stops
(`Stopped early`), other failures (`Didn’t complete`), and uncertain outcomes
(`Outcome unknown`) in both the fixed-height docked caption bar and the Activity
list. A step's status, `failedFrom` and supplied view are written when its
request ends, which can follow its screenshot's publication; the player re-reads
the newest page when the chat's latest step differs from the one it holds or a
held step's request had not ended. A request known to have attempted no input
(refused before dispatch, rejected for reusing a consumed view, or expired
before it was sent) keeps no action, so the player draws only requests that sent
or may have sent input. When several such requests named one view, it draws the
one that completed, otherwise the latest. No step has acted on the newest
screenshot yet, so following live draws the chat's current request there
instead: a chat's `activity` carries that request's action from the moment it
starts, and the player draws it only when its view is the shown screenshot's.
Deletion removes them with the image indexes. `marker.ts` pairs a step with the
later step whose request used that step's view, by view identity only, so
interleaved tabs cannot be mismatched. `tape.tsx` draws the pointer and rings
over the screenshot in an SVG whose viewBox is the image's pixel size.
`pointer.tsx` draws the pointer from `extension/agent-pointer.ts`, whose artwork
and motion reproduce the on-page fill pointer (arrowhead, logo badge, glide and
press). The pointer visits a batch's points in order, sped up to fit one replay
step, with synced focus rings on multi-field `write_fields` targets, a `Next:`
replay hint in the docked caption bar, and a gentle cycling animation while live
in flight so it does not freeze while waiting for capture. A failed or unknown
request gets dashed rings from `failedFrom` onward (defaulting to index 0 when
absent) and omits the pointer on unconfirmed points: its input at those points
may or may not have landed. Steps recorded before this change, monitor-only
captures and views no loaded step acted on show no marker. The extension, its
wire and MCP are unchanged; the Worker and its hosted monitor page ship
together. Only `extension/agents/` imports `extension/agent-pointer.ts`.

The standalone web monitor has no task composer, agent replies, agent
pause/resume, approvals, questions or execution command channel; its task
player's Play/Pause and Jump to Current move only the viewer's position. The
[ChatGPT app](#private-chatgpt-plugin-and-shared-monitor) delegates new-chat
creation to its host. Humans and agents converse in their original
ChatGPT/Claude/Gemini chat. A blocked agent asks the user there; `request_help`,
`wait_for_help` and `cancel_help` are retired.

Archive/Unarchive organizes tasks; task deletion removes their history and saved
files. The UI uses the `hidden` SQL/wire field and visibility endpoint. Card and
detail actions share one native auto popover portaled outside the moving card
grid (explicit opening focus, Escape and outside dismissal), including chat
links, persistent pin/unpin and explicitly confirmed activity deletion. The task
page shows Pin and Open in Chat as its own header buttons, so its menu keeps the
chat link form, Archive/Unarchive and Delete. It swaps in place between the
action list, a locally validated chat link form and the deletion confirmation. A
failed change shows a plain message and logs its cause. Afterwards focus follows
the task's actions button into its new section, else the task list heading.
`POST /monitor/pin` and `/monitor/delete` use the existing authenticated,
same-origin mutation boundary. Task pagination puts pins first. Snapshots and
details carry `tasksEpoch`. `createdRevision` stamps each activity at insertion
with the current task revision. Migrated rows use 0. Metadata edits retain it.
Recreation uses a new revision even if wall time repeats.

Delete erases only the selected activity’s chat, request, action, image-index
and invitation metadata, and the receipts of files saved in it; their bytes
follow through the local file sweep. It preserves request ID tombstones so old
completions settle without recreating metadata and old captures cannot publish.
Deletion and user edits to pins, archive status or chat links atomically
increment the durable task revision, invalidating cached task pages and stale
details/snapshots across viewers without fencing unrelated captures.
URL-selected tasks outside the first page are revalidated against that revision;
an explicit local deletion skips reopening its erased detail. Pending URL
selections wait explicitly across disconnects, can be canceled, and resume on
the next connected snapshot; unavailable details retain their URL and offer an
explicit reload. A selected older activity stays mounted with a refreshing label
and disabled mutations while its metadata is revalidated, preserving its
timeline selection and focus; failed revalidation removes unvalidated cached
metadata. Timeline reads and held images are scoped to the row’s creation
revision so delete/reconnect coalescing cannot retain erased steps. Ordinary
pin/archive/link edits do not reset history. Browser input already admitted
still settles; tabs, host chats, other activities and account/browser ownership
stay intact. New work for the deleted ID needs an explicit connect again. Bulk
deletion also erases request tombstones. There are no screenshot-only Clear or
Reset monitor operations or endpoints. Settings has one bulk action, Delete all
browser data, described below. Usage reports referenced image bytes, not total
local quota or physical cloud storage. In-flight input is never recalled or
replayed by data deletion.

Viewer WebSockets carry only change notifications. Monitor writes require their
same-origin owner; extension metadata publication requires its extension Origin
and live connection token. Account identity, browser addresses and task hashes
are separate: public IDs are never credentials. File delivery uses the exact
account receipt and connection; byte streams are transient and are never stored
by the Worker. Every route requires Ventrilo sign-in, with private/no-store,
nosniff, same-origin resource headers and a restrictive monitor CSP. No public
bucket, reverse execution API or inferred alternate target is introduced.

The account's browser row owns its automatic name, optional nickname, coarse OS
hint and opaque name revision. Chrome supplies the primary profile account email
through `identity.email`, including when Sync is off. The extension sends the
email in the authenticated browser status POST body. The bridge requires the
configured extension origin and current browser grant. The Monitor store
reserves the lowercase email as the first default within that Ventrilo account.
Further installations get ` - Device 2`, ` - Device 3`, and so on. The assigned
default persists with the installation record across reconnects, renames and
resets. Profiles without an available email use the platform-based Chrome label.
Names are plain display text, resolved by installation UUID in Settings, storage
and screenshot states. Chrome Options opens the hosted editor. The hosted
monitor and fullscreen MCP App use the same rename and reset contract regardless
of browser presence. A name edit replaces its revision without changing last
seen.

Browser access lives beside browser display metadata in the account Monitor
store. Disconnecting an installation by its access revision (including while it
is offline) requires an authenticated browser session in hosted Monitor
(`/monitor/`); embedded Settings keeps browser disconnect discoverable via a
one-click `openLink` handoff (`?settings=browsers`) while retaining inline
browser rename. The account bridge ends that browser's socket and rejects its
old grants at command, observation and file ingress. When a socket finishes, the
extension cancels its work that is still waiting for local dispatch. Cleanup
continues. Input already sent may have acted, so its outcome remains uncertain.
Disconnecting preserves history under the existing retention policy and hides
the row from browser management. Files still require their owning browser's live
connection.

During admission a connection can opt in to a removal-only key issued for its
exact grant. After confirmation the extension registers the first-party Chrome
uninstall URL for that enrollment. The page reads the key and opaque account
object ID from its fragment and sends a same-origin POST. The existing grant
transaction consumes the key, retires that installation, and records that an
uninstall was reported. A replaced grant or a reset account store cannot use the
old key. The report does not require a current browser socket or web session.
Chrome delivery is best effort. Settings can remove the old entry whenever the
report is unavailable. Reinstall creates a fresh installation UUID, and an
in-place update preserves the UUID and local files when Chrome retains storage.

The hosted monitor and onboarding pages get their expected extension package ID
from the Worker's configuration. In regular Chrome, the extension answers a
read-only identity request from an active top-level `/monitor`, `/setup`, or
`/connect-browser` document on its exact configured origin. It returns the
existing consented installation UUID. A separate `extension-installed` request
returns only `{ installed: true }`, including before consent or while
disconnected. Both requests retain the same exact-origin, active top-document
admission checks. The monitor marks a matching account record as this browser.
URL selection and embedded views do not supply that identity. Browser names
belong only to the account row and share its deletion and inactivity lifecycle.
The service worker and Chrome Options share Extension's installation module. It
and the hosted UI validate identity messages through Monitor's public contract.
The Options link uses Extension's configured server origin.

## MCP usage analytics

Completing the Terms and Privacy Policy flow enables account-linked PostHog
analytics for accounts without a stored preference under the current onboarding
default. The account bridge remembers either DNT: 1 or Sec-GPC: 1 from sign-in,
authenticated MCP, hosted Monitor or browser connections. An opt-out takes
effect for the whole account. The Worker normalizes these signals to its
existing internal opt-out header and never forwards either to PostHog.

Hosted and embedded Monitor Settings share the Usage analytics control and the
account bridge's preference operation. The hosted mutation requires its owning
origin. Both hosts use the authenticated account and current Monitor generation.
No browser connection is needed. An explicit enable requires a request without
an active privacy signal. A later signal opts the account out again. The account
bridge checks the existing boolean preference at delivery and records no event
for reading or changing it. History and file erasure clears daily connection
markers and preserves the analytics preference. Full account deletion clears the
preference, lets already-admitted egress settle within its normal timeout, and
uses account-wide PostHog person and event deletion by Firebase UID.

The Worker uses the shared analytics project's public ingestion token for its
environment (development for developer Workers, production for the production
Worker). The analytics zone in `src/analytics/index.ts` owns the payload
allowlist and HTTPS batch transport. The extension adds its existing retry count
to the socket handshake. It requires no new Chrome permissions. All delivery
uses Worker or Durable Object `waitUntil`, with a five-second egress timeout.
Delivery is best effort; outages can undercount activity.

Every event has product `ventrilo_mcp` and the authenticated account ID as
`distinct_id`. GeoIP enrichment is disabled. Never send page content, URLs,
typed text, tool arguments or results, raw errors, screenshots, filenames, chat
links or IDs, email addresses, access tokens, IPs or request headers.

| Event                                            | Occurrence and properties                                                                                                                                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mcp_auth_completed`                             | Confirmed sign-in, extension enrollment, or OAuth consent approval. Surface (`oauth`, `setup`, or `extension`), client (for OAuth, else `null`), and `is_new_consent`.                                                         |
| `mcp_app_connected` / `mcp_app_disconnected`     | Successful OAuth code exchange or first removal in Settings. Disclosed app identity and client. Disconnect also has `reason` (`user_removed`).                                                                                 |
| `mcp_client_connected`                           | First successful MCP request outside the app-only Monitor transport per UTC day, account and client. Client is Claude, ChatGPT, Codex, Gemini or other. Version is numeric when supplied.                                      |
| `mcp_tool_called`                                | Terminal response outside the app-only Monitor transport, including validation and unknown-tool failures. Tool name, client, bounded outcome, elapsed milliseconds, nullable `activity_key`.                                   |
| `browser_task_started`                           | Confirmed registration before browser discovery. Client and whether the activity has a parent.                                                                                                                                 |
| `browser_task_completed`                         | Confirmed task transition out of working state: `done` (`completed`), `needs_help` (`halted`), Monitor Stop (`stopped`), or deleting a working task (`failed`). Client, outcome, and elapsed milliseconds since the run began. |
| `monitor_opened`                                 | Successful open_monitor request or authenticated hosted document load. Surface, entry and display mode. An embedded request reports unknown entry and mode where the host supplies neither. Web loads include reloads.         |
| `monitor_activity_interaction`                   | First visible Watch view or first deliberate review of an older step during that visit. Sends only the action (`viewed` or `history_reviewed`).                                                                                |
| `extension_connected` / `extension_disconnected` | Accepted browser socket and its closure. Extension version and reconnect attempt (null for older builds). Disconnect adds numeric close code and a recognized reason or unknown.                                               |
| `browser_installation_enrolled`                  | First authorization of a new browser installation in the account Monitor store. Sends the account-scoped `installation_id`.                                                                                                    |
| `browser_installation_uninstalled`               | An accepted Chrome uninstall report for the installation and its grant. Sends the same `installation_id`, including after sign-out when the report is still current.                                                           |

Installation analytics use a version-independent hash of the account and local
installation UUID. The hash is separate from the one-time uninstall key. Only
first enrollment in the current store and confirmed uninstall reports emit these
events. Reauthorization while the browser or grant record is retained,
reconnect, manual removal, and expiry do not emit lifecycle events. A privacy
signal on either request suppresses its event. Signed-out reports use the
account's stored analytics choice. The Worker timestamps these events when it
accepts the transition, before delivery to PostHog.

For a seven-day uninstall cohort, group by account and installation ID and use
the earliest observed enrollment, including across Monitor resets or retention
that can allow the same installation to enroll again. If the earlier event was
unavailable, the later enrollment can be the first observed event for a
returning installation. Count an uninstall only if it follows the first observed
enrollment within seven days, and compare cohorts after the full window. Chrome
reporting starts when the extension registers the uninstall URL. Removals before
that point, releases without reporting support, and lost Chrome reports limit
coverage. Chrome Web Store aggregates cover pre-enrollment installs and
removals.

The three app-only tools (`monitor_read`, `monitor_update`, and `monitor_panel`)
bypass the MCP usage recorder. Keeping a visible panel open polls state every
two seconds. These reads generate no analytics batches and cannot mark an idle
account active. Repeated user tool calls each count as an attempt. Each
successful `connect` registration counts even if it reuses an existing task
card. Following a tool's Monitor link can produce both an MCP open and a web
document load, so the dashboard shows each surface separately.

`activity_key` groups browser operations by the Monitor root card they resolved
against. The root and nested workers share one opaque account-scoped key signed
with a Worker-only secret for the card's lifetime. Account erasure removes the
secret. Stops, resumes, and completion preserve the key. Recreating a root
changes its creation revision, and a Monitor data reset changes its generation.
Both produce a new key. An orphaned worker, a call that fails before resolving a
card, and calls without browser or task file work carry `null`. The key travels
in private bridge headers so older peers can keep sending and reading the
existing JSON. The MCP tool response contains no analytics key. Count distinct
non-null keys among successful browser operations in the reporting window,
grouped by account and client as needed. Registration and completion events are
unnecessary for that count.

OAuth analytics preserve the existing `client` value and add `app_name`,
`app_domain`, and `app_connection_key` to app lifecycle events, daily MCP
sightings, OAuth consent, tool calls and attributed task starts and completions.
Daily sightings deduplicate by connection when the grant carries an app identity
and by client for older grants. These fields come from the authenticated OAuth
grant. Analytics use the app name and sign-in domain shown on the consent page.
Names are bounded and stripped of control characters. URLs, email addresses,
known raw identifiers and IP-literal sign-in hosts are omitted. The opaque key
identifies a grant across token refreshes and changes for a replacement grant.
Monitor ties app attribution to the current task run so a Stop from another
surface can retain that run's app.

The connection event requires a successful first code exchange. Settings removal
records the account grant's first revocation. App replacement and automatic
expiry emit no disconnect event. Account deletion erases account analytics and
revokes grants. Grants issued before app identity was saved in OAuth record only
their existing client label. The provider gives the initial refresh token 30
days and renews that expiry on a successful refresh. Ordinary tool calls do not
extend expiry. Lifecycle counts and tool activity alone cannot reconstruct which
grants still have access.

The Monitor emits `monitor_chat_link_interaction` with one fixed action for
opening Add or Change chat link, inserting a paste into that field, or
activating Open chat (including worker and menu links). This counts interaction
attempts, including pastes later canceled. The shared Monitor update transport
carries only the action name; neither clipboard text nor the chat URL is
inspected by analytics. The Monitor contract imports the analytics-owned action
schema. Socket close codes and retry attempts are diagnostic metrics; expected
closes are not a failure-rate measure.

The hosted and fullscreen embedded Watch views report `viewed` once per visible
detail visit, including when the activity has no steps yet. Selecting an older
step or starting historical replay reports `history_reviewed` once per visit.
Automatic live follow, hover previews, and pausing and resuming live playback do
not count as review. The current viewer generation and the account's analytics
preference apply to both actions. Older Monitor builds may have no coverage.
Within a reporting window, start with accounts that completed a browser
operation. Group those accounts by whether they reviewed history, viewed an
activity without a recorded review, or had neither event. The events carry no
activity ID and support account-level grouping.

Daily active accounts are distinct measured accounts attempting a named,
user-facing production MCP tool during a UTC day. Weekly active accounts use the
trailing seven UTC days. Failed attempts count. Background Monitor reads and
updates, panel loads, developer diagnostics, unknown tools, polling and socket
activity are excluded. Overall counts deduplicate across clients.

## Retention, deletion and consent

`retentionMs` (30 days, Monitor's public contract) is shared by the account
metadata store and extension file cleanup. The Worker owns records and command
admission; the extension owns durable bytes. No additional privacy service,
cloud file storage, deletion queue or permanent server deletion ledger exists.

**Retention.** The account Durable Object's alarm expires each request, action,
screenshot index and generic-file receipt by its own age, tasks 30 days after
last activity, old taskless sessions and idle browser records. Connected
browsers count as seen now. Monitor and Stored files perform their expiry in one
transaction. Connector and viewer upgrades establish alarm coverage for their
session deadline before accepting the socket. The same alarm closes idle expired
sockets and prunes expired revocation markers. Record retention keeps a
one-minute minimum delay. Maintenance scheduling failures are logged and
requests try scheduling again.

The extension removes files past their stored age at startup, after an accepted
connection and every 15 minutes. For this live account only it asks
`POST /monitor/forgotten-files` which of its files no longer have a screenshot
index or receipt. This requires extension Origin and an accepted live producer
token, accepts at most 1,000 file IDs, and returns only IDs the extension asked
about. Files stored within ten minutes are excluded to allow publication to
finish. The extension deletes precisely the returned files. There is no push
notice; task-deleted files normally disappear within about 25 minutes while the
extension runs. Without a connection, only age cleanup applies. A failed pass
reports the concrete cause and leaves unfinished work for the next pass.

**User controls.** Archive changes task organization. Delete task erases that
task's server history and receipts in one transaction; reconciliation removes
its local files. Deletion requires the task's creation revision to guard against
a stale confirmation deleting a replacement task.

Shared Settings is a full Monitor page with Access, Privacy & data, and Account
tabs. The toolbar and account handoff open their corresponding sections. In
Privacy & data, the local storage controls are available to the active top-level
hosted Monitor when its live account generation matches the extension’s
confirmed connection. The storage meter shows all committed payload bytes in
that profile. The 10 GB default is a local limit, and Chrome’s
`unlimitedStorage` permission lets the extension use space on the profile’s
disk. The extension rejects a new limit above Chrome’s current free-space
estimate. Reducing the cap below current usage leaves saved files available and
prevents new writes above the cap. Embedded views direct users to the Chrome
toolbar for this device-only control and expose the same account-wide settings.

Images returned by a browser tool await the local file write so a limit or disk
quota failure reaches the model as a screenshot error. Images whose Monitor
write is skipped or fails for another reason still check available capacity. If
the extension cannot check capacity, it withholds the image with a distinct
storage-check error. Existing input receipts survive a screenshot error. A newly
written image withheld by the subsequent privacy check is removed from the
profile. Background-only storage failures are recorded as capture issues in task
metadata. Deleting old tasks lets the retention sweep reclaim their files. The
cap can also be raised when the profile's disk has space.

Local clear pauses new file writes for the confirmed account in this profile and
waits for existing writes. Captures admitted before the pause ends cannot start
a late local write. The extension rechecks the originating document before
sending the producer-authenticated clear request. The Worker derives the browser
from the current accepted socket, retires its screenshot and file receipts and
closes pending screenshot publication for it in one transaction. Task history
stays. The extension then clears this owner’s local bytes. Failure leaves an
explicit incomplete result and the ordinary retained-file sweep can remove bytes
whose receipts were already retired. Other profiles stay outside this operation.

Delete all Ventrilo history and files uses same-origin authenticated
`POST /monitor/delete-data` with `{}`. It settles pending commands as unknown,
retires browser and viewer sockets, clears Monitor and file receipt storage in
one transaction, then confirms deletion by closing sockets with 4003. The shared
alarm and active browser session revocations survive this reset. Storage failure
closes retired sockets with 1011 and returns an error rather than confirming
erasure. All connected monitor pages clear their cached history on the confirmed
close. The deleting page stops new requests, cancels queued screenshots, drains
requests already sent and stays closed after success. Late publications cannot
recreate deleted task content. Other accounts, exported downloads, AI-app chats
and the broader Ventrilo account are outside this operation. AI-app
authorization is not revoked; new explicit work can create fresh account
metadata.

**Reconnect and interrupted cleanup.** MonitorStore creates one random account
data generation UUID with a fresh store. It survives normal restarts and task
deletion, but not bulk erasure. A newly created store always has a new UUID.
`connector_ready` supplies account, generation and producer token. A browser
socket remains unavailable for catalog listing, input, file reads and metadata
publication until the extension acknowledges that generation and the server
confirms acceptance. Pending handshakes have finite timeout and socket budgets.

`extension/account-data.ts` owns the extension's per-account enabled/deleting/
disabled state in local storage. A generation mismatch or deletion close records
`deleting` before any local erasure. The composition waits for stores already
committing, removes only files with that account owner, then records `disabled`.
Startup resumes interrupted erasures. A generation mismatch ends the connection;
a subsequent explicit toolbar reconnect enables it. Automatic restarts and
transport retries cannot re-enable a disabled account. One serialized account
transition queue prevents overlapping erasures and handshakes. Account cleanup
preserves the extension's installation identity.

**Terms.** On install the extension opens hosted browser enrollment, reusing any
pending app authorization tab. The original authorization or setup resumes after
enrollment. With no such tab open, an open `/local-cli` page is reloaded
instead, so a no-account setup is not sent to sign-in; the signed-out enrollment
page links to `/local-cli` unless an app authorization is waiting on it. Browser
enrollment can reuse the current session if it accepted the current Terms and
Firebase authenticated the account within five minutes. The page displays the
account, and an explicit click sends a session-bound stamp through the local
extension. The Worker checks the cookie, stamp, Terms and original
authentication time again before enrolling that installation with the same
session. Older sessions use the Google sign-in and Terms form, which uses a
conspicuous sign-in-wrap disclosure directly beneath the action button naming
the button and linking to the Terms of Use and Privacy Policy (associated via
`aria-describedby`) instead of a pre-action checkbox. The site records
acceptance with the verified Firebase identity before asking the extension to
enroll. Recording acceptance alone creates no session or browser grant. The
Worker records the accepted version and timestamp per account. An existing
session without current acceptance can agree without repeating Google sign-in.
Each AI app still requests browser access on its own authorization page.

**Retention limits.** A stopped/offline extension cannot delete device bytes
until it runs again. Files on disconnected accounts can still expire by age.
Request tombstones have no content and remain until bulk deletion. Ventrilo
sign-in records and exported files are outside this data store. Local IndexedDB
blobs rely on OS and Chrome profile storage without additional application-level
encryption.

Static/build success does not establish runtime privacy behavior. Live
verification records and remaining runtime limits are maintained per release.

## Worker origin and developer Workers

### Shared Ventrilo account deletion

The account service is the only coordinator and entry point for whole-account
deletion (`Account service -> Browser MCP` one-way). Browser MCP holds no
outbound account service binding and exposes no account-deletion submission
endpoint. Monitor Settings across all surfaces (hosted web Monitor, embedded
AI-app panels and personal developer Workers) links out to the
environment-matched account portal `/delete-account` page via the
account-neutral `ACCOUNT_DELETION_URL` configuration
(`<meta name="ventrilo-account-deletion">`). Resource v27 replaces earlier
embedded Monitor readers. The narrower Delete all browser data operation remains
independent inside Browser MCP.

```mermaid
flowchart TD
  Monitor[Monitor Settings] --> Portal[account portal /delete-account]
  Settings[Account Settings] --> Portal
  Portal --> Account[Account lifecycle]
  Account --> Durable[Persist request and retry alarm]
  Durable --> Erase[MCP private AccountDeletion entrypoint]
  Erase --> Fence[Permanent AccountBridge execution fence]
  Fence --> Cloud[Erase Monitor metadata, receipts and exclusions]
  Erase --> Feedback[Erase feedback and fence late submissions]
  Erase --> Auth[Revoke OAuth grants and erase sign-in records]
  Durable --> Firebase[Delete shared Firebase identity]
  Durable --> Cleanup[Existing retryable account cleanup]
  Cleanup --> AccountData[Erase account data]
  Cleanup --> Erase
  Cloud --> Online[Connected extensions erase account files]
  Cloud -. next startup or maintenance .-> Offline[Offline extensions erase account files]
```

The named `AccountDeletion` entrypoint is always active and accepts only a
private service-binding POST with a Firebase UID and matching Firebase project.
It sets the account's strongly consistent DO fence before erasure, preventing
cookie sessions, MCP access, token refresh and fresh sign-in from restoring
access. The fence survives all resets and late messages. The erasure operation
is repeatable and returns `{deleted:true}` only after server content and
credentials have been removed. The account service invokes it before Firebase
cutoff and again during final cleanup; failure remains unfinished work in the
existing lifecycle and queue. Permanent erasure also removes the account's
connected-app access/use records; the fence precedes their ingress and prevents
late requests recreating them. The feedback inbox erases the account's
submissions and saves a content-free fence in one transaction, so a request
already admitted at the MCP boundary cannot recreate feedback after erasure.
Cloudflare's recovery history can retain earlier database states for up to 30
additional days. The operator recovery procedure leaves feedback history
unrestored. The narrower browser-data reset retains connected-app records and
feedback.

Sign-in owns OAuth revocation and paginated removal of hashed browser-session
records, pending consent-account mappings, the shipped Terms acknowledgment and
the legacy connected-app history. Terms erasure uses the exact Session-owned key
for the only shipped wording version, avoiding a global Terms listing. New
records carry atomic account ownership metadata; legacy records use bounded bulk
reads. A content-free DO checkpoint preserves completed pages and partial-page
progress across the 25-second and operation budgets. Revision comparison rejects
concurrent stale progress writes, including after a completed pass. The pinned
OAuth provider's account-scoped token prefix is also swept to remove orphaned
tokens. Account writers recheck the DO fence after committing and remove late
records or grants. Token exchanges additionally recheck after provider
settlement and revoke their exact grant before returning a deletion error,
preventing an in-flight exchange from returning newly minted credentials.

The extension keeps the immutable 64-hex AccountBridge DO ID
(`connector_ready.account`) as its durable local ownership key for IndexedDB
files, account state, and legacy page exclusions, while storing the mutable
HMAC-signed routing token (`connector_ready.routingToken`,
`v1.<64-hex-do-id>.<base64url-hmac>`) as rotatable metadata and registering
Chrome's uninstall URL with a separate uninstall-scoped token
(`connector_ready.uninstallRoutingToken`). All three unauthenticated bridge
routes (`/browser/deleted-accounts`, `/monitor/browser-uninstall`, and
`/file-uploads/<bridge>/<token>`) verify a purpose-bound Worker HMAC across
`[BRIDGE_ROUTING_SECRET, BRIDGE_ROUTING_SECRET_PREVIOUS]` before calling
`DurableObjectNamespace.idFromString()`, preventing cross-route token replay and
allowing zero-downtime secret rotation without orphaning local files. Extensions
before store 1.0.5 reject unknown `connector_ready` fields, so Bridge sends both
routing tokens only to extensions that advertise `video-tools`; older extensions
stay connected, and their token-based checks report unavailable until they
update. The erasure-only `/browser/deleted-accounts` check works without a
sign-in cookie, requires the extension Origin, enforces a bounded 16-account
batch cap and isolate-local per-client rate guard, and returns only
completed-erasure tokens from the requested distinct set. The DO read never
initializes Monitor state. Startup and existing 15-minute maintenance perform
this check independently of authentication recovery; an ordinary 401 never
causes local deletion. Confirmed erasure uses the existing serialized, resumable
account-file cleanup and preserves other accounts. A switched-off browser cannot
erase until it runs again. Exports and third-party AI-app chats remain outside
these stores.

Shared deletion pairs each hosted account-service environment 1:1 with its
matching Browser MCP Worker and Firebase project after cutover (production with
production, staging with staging). Development keeps
`MCP_ACCOUNT_DELETION_ENABLED` off until the shared development Worker is wired.
Local/Docker enable it for explicit fixtures or the candidate-backed acceptance
graph. Personal developer Workers link to their configured development deletion
URL and have no outbound service bindings; shared development does not erase
personal developer Worker stores.

Deploy a deletion-capable private receiver with the matching Firebase project
before deploying the matching `MCP_ACCOUNT_DELETION` service binding; Wrangler
validates the target Worker at deploy time, and a mismatched Firebase project
(HTTP 403) or disabled receiver (HTTP 503) causes the synchronous deletion
endpoint to return HTTP 503 while its durable alarm retries. When switching an
existing Worker to a different Firebase project, clear or retire pre-switch
sessions, OAuth grants and DO data because stored credentials are keyed by UID
without a project tag. A future Worker/domain change must keep the caller
pointing to the active stores; unbound legacy stores and old opaque
browser-profile IDs require a separate migration/erasure decision. Refresh the
host MCP catalog and load the matching extension before acceptance. Source and
local evidence do not establish deployed behavior.

`MCP_ORIGIN` is the Worker's one configured public HTTPS origin. Composition
parses it per request and derives the monitor URL, the monitor CSP's WebSocket
source, the OAuth issuer and `/mcp` resource, and MCP's allowed hostname from
it. The extension reads the same origin from `extension/server-origin.ts`, a
build-time define from `scripts/extension-defines.ts`;
`scripts/build-extension.ts` writes the manifest's WebSocket `connect-src` from
that value, so `extension/manifest.json` names no server.

Sign-in (`src/sign-in/`) owns account identity. People sign in with their
Ventrilo account: the Firebase project named by `FIREBASE_PROJECT_ID`, whose web
config (`FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`) the `/signin` page uses for
Google sign-in. The page posts a freshly minted Firebase ID token once; the
Worker verifies it against Google's published certificates (RS256, issuer and
audience of that project, at most five minutes old, not anonymous) and never
stores or forwards it. The Firebase user ID is the account ID that keys Durable
Object state.

Session sign-in and browser enrollment cap the JSON body at 16 KiB before
parsing or token verification. The reader counts actual streamed bytes,
including extra fields, and cancels at the first oversized chunk with HTTP 413
regardless of `Content-Length`. The token keeps its 8,192-character limit.

Two credentials carry that account, for different callers:

- AI apps use this Worker's own OAuth 2.1 server
  (`@cloudflare/workers-oauth-provider`, storage in `OAUTH_KV`). `/mcp` is the
  only protected resource; its access tokens are rejected anywhere else.
  Discovery, CIMD and dynamic registration, `/oauth/token` and refresh-token
  rotation belong to the library. `/authorize` signs the person in and shows
  consent naming the client and its redirect host. Consent form submissions
  require the exact Worker origin before the pending transaction is consumed.
  The consent page uses same-origin referrer policy for its native forms. Grants
  refresh for as long as they are used at least once in 30 days.
- Browsers (the extension's `/browser/*` socket and producer requests and the
  monitor tab) use the `__Host-ventrilo-session` cookie the sign-in sets:
  HttpOnly, Secure, SameSite=None (the extension's requests come from its own
  origin), 30 days, stored only as a hash in `OAUTH_KV`. Extension admission
  additionally requires an account-owned grant binding this installation UUID to
  the exact session. The hosted `/connect-browser` flow obtains fresh
  authentication and submits it through the exact local extension. Its
  authenticated server handler is the only route that enrolls a browser. Opening
  a signed-in page and approving an AI client's OAuth grant confer no extension
  access.

Connected AI apps in shared Settings lists OAuth grants for the authenticated
account. Approval time and identity come from the grant, using the consent
snapshot where available. Rows show the connection time and identify apps by
their stored hosts, using a reported name only when no host is available. Each
row opens confirmation for its own grant. The account bridge keeps the display
identity and revocation time for grants revoked through Settings, so the row
remains visible after token cleanup. Account erasure clears these records. The
account bridge records last authenticated MCP use by grant ID. Browser
connection status and Monitor history do not decide OAuth access.

Hosted Monitor Settings owns connected-app revocation: revocation requests
require the owning browser session and the hosted origin, and the account bridge
rejects MCP OAuth `grantId` revocation actors with HTTP 403. Embedded Monitor
Settings keeps the read-only connected-app inventory visible and hands off
revocation to hosted Monitor (`?settings=browsers`) via `openLink`. The bridge
checks the browser session and durably blocks the selected grant in one account
operation. Both MCP resource access and new token exchanges consult that block.
Provider KV cleanup removes the grant and tokens. An exchange already past its
check can finish writing, but its resulting credentials are blocked. Settings
can retry cleanup when a blocked grant still appears in the provider list.
Browser sign-out and browser-data deletion leave OAuth grants and their
revocation markers in place.

**Connected-app revocation acceptance.** The old Setup record grouped OAuth
approvals by redirect host and carried no grant identity. Sign-in now lists the
provider's grants, and the bridge applies revocation to the selected grant
across MCP and token exchange. The acceptance criteria cover existing grants,
the next request and refresh after removal, and unaffected sibling grants and
browser sessions.

The application candidate `7a732c4` used OAuth provider `1.2.4`. Its compiled
Worker (SHA-256
`584a991625b8ba1c4d1830e1ca2bf82ca97dd2f8dccfac4af6d72bf253b9ad54`) ran in local
Workerd with two independent registrations sharing a redirect host. Hosted
Settings and the actual MCP read agreed. Removing one grant deleted its KV
records. Restoring those fixture records failed to restore access or refresh.
Restoring a signed-out browser cookie's KV record also failed to restore
revocation authority. The sibling grant and a current browser session still
worked. An actor probe verified that browser-data deletion preserved a block.
Tests separately covered a pre-change access token and an exchange whose KV
write finished after removal. Chromium fixtures checked confirmation, same-host
identity, hosted Settings with the viewer offline, and the fullscreen handoff.

Independent Claude design feedback led to testing the in-flight exchange and
pre-change credentials and labeling self-reported names. Codex and Claude found
no actionable defects on `7a732c4`. Modern Web Guidance `1.0.1` informed named
controls and live error announcements in the existing native Settings dialog.
The local logs retain sandbox and fixture setup failures and the successful
retries under local verification logs. Deployed cross-region behavior, a live
Chrome extension socket, and the genuine fullscreen MCP host remain unverified.

The shared Settings follow-up `a62d815` uses the ordinary connected-app grant
for the same revoke operation available to hosted users. The compiled Worker
(SHA-256 `627c4b09bf79aa3c87e625ee525af7da6e5bdbc87d67877f422b52b032ef7d16`)
accepted same-account peer revocation and self-revocation through
`monitor_update`. A valid grant for another account could not remove the target.
The removed grants lost MCP and refresh access even with restored fixture KV
records. The sibling and current browser session retained access. Chromium
fixtures verified the same confirmation, cancellation and result in both panels.
A probe using the earlier hosted route returned 405. The rerun used the current
contract. Claude's targeted review found no actionable defects on `a62d815`.

The merge with main at `d8a6f60` combines revocation with the ordinary grant for
page exclusions. In the compiled Worker (SHA-256
`5082f7334ee112e56a304d6416a6cd26d7013f812df1b5309c5c5d09abbff8ad`), the same
ordinary grant saved exclusions through MCP and revoked a peer app. Hosted
Settings saw the saved revision, and a separate account retained its own policy
and authorization. Chromium fixtures exercised both actions inside each Settings
surface.

Hosted Monitor Settings, Setup and app authorization submit the same sign-out
POST, independently of OAuth approval. The route requires the exact Worker
origin. Monitor and Setup use same-origin referrer policy for native POSTs. The
sign-out handler records session revocation before deleting the cookie. It
closes viewers and ends extension access for that session, leaving the browser
listed for reconnection. A successful sign-in also retires the prior cookie
session when replacing it.

OAuth consent asks the account bridge to authorize the exact session immediately
before provider grant issuance. The bridge decides against the durable
retirement record. An approval decided first can finish and exchange after
sign-out. A retirement decided first prevents the provider from creating or
replacing a grant. Hosted Monitor carries the same session binding and rechecks
it before committing an awaited mutation or releasing an awaited image response.
Embedded Monitor uses its authenticated app grant.

**Session retirement verification.** The previous consent path trusted a KV
browser session, and hosted Monitor HTTP often sent only the account identity.
The contract above was verified in local fixtures on Worker source `1a9d37b`
under the repair policy at `4e4d692`. The fixtures covered a policy write and an
image response that were waiting when retirement occurred. Codex reviewed the
bridge and release wiring. Claude verified the final approval boundary and
embedded write. The local check passed 986 tests. The image response check used
a controlled loader. Production deployment and mixed-version behavior were
outside this verification.

Without a session, `/`, `/monitor/` and `/setup` redirect to `/signin`; other
routes return 401. Unavailable Google certificates fail the sign-in request.
Certificate downloads and key imports share one in-flight refresh per Worker
isolate. A 30-second cooldown after each attempt bounds refreshes across unknown
key IDs and failed downloads. Fresh known keys remain usable during a refresh;
expired certificates are never reused. A newly rotated key may need up to the
cooldown interval before it can be verified. This is an isolate-local work
bound, not a fleet-wide request rate limit.

App authorization has a Sign out footer; Setup has the same form in its top bar.

`/setup` checks for the configured extension and its current account grant. Its
enrollment check is bound to the account that rendered the page and works while
the socket is offline. A browser that finishes setup on its own stays on
`/setup`, where the page reveals the illustrated Claude and ChatGPT guides. Both
guides have five steps and share one position, so the top bar switches apps in
place. The last step's Finish setup reads the connected apps and either shows
the connected panel or says the app is not connected yet. Monitor Access opens
the same guides directly, even from a profile that has not enrolled. While a
guide is open it listens on the Monitor's live channel and reads the connected
apps; an app that was not connected when the page loaded and has since completed
token exchange or used its access replaces the guide with the connected panel.
Approvals that were never exchanged keep the guide. Monitor's first-task Home
shows the same confirmation, and both take their starter prompts from Monitor's
`first-task.ts`. When an AI app started setup, explicit browser enrollment
resumes the pending app authorization. App authorization shows the client,
account, access details and Connect/Cancel controls. Approving an AI app does
not enroll a browser. A Connect page open longer than its ten-minute approval
reloads itself once installation is detected.

Approval sends the original tab to the registered callback and includes the
Monitor handoff when the extension is active, opening a separate inactive
waiting tab; after a successful code exchange, the account bridge atomically
records the grant's exchange marker, a recent-exchange timestamp (covering
Workers KV's two-minute propagation window and retained across the ten-minute
window for rollback compatibility), and the short-lived, session-bound
onboarding receipt, then the waiting tab becomes the active Monitor home. New
grants require exchange or usage evidence so unexchanged approvals do not count
as connected, while pre-upgrade grants without the tracking flag remain counted
unless revoked. Cancel and failed exchanges do not trigger the handoff. Chrome
extensions without the waiting-tab message still reach the OAuth callback.
Plugin Run setup can open an account-bound Monitor home link when the host
already has app authorization. `browsers` returns `setup_url` and a next step
while no browser is connected. If a single-use approval expires, the notice
links to `/setup`.

Browser names can be edited or reset in Monitor Settings → Browsers. An empty
browser list links to Setup for the Chrome profile that opens it. Sign-in
required and Remove explain how to reconnect from the toolbar in the affected
profile. Sign-in, Connect this browser and the extension-removed page follow the
system's light or dark preference; setup and authorization stay light. Monitor
Settings → Appearance chooses System, Light or Dark per device; System follows
the device, or ChatGPT's theme inside ChatGPT.

Each build target also fixes the extension's identity. `extension-defines.ts`
owns the production and developer manifest keys (public keys only; unpacked
builds need no private key) and derives Chrome's extension ID from them. The
build writes the target's `key` into the manifest. Extension code reads its own
ID at runtime, so a store build, which has no `key`, works under the ID the
store assigns. The production key is the Chrome Web Store item's public key, so
unpacked production builds get the same ID as store installs. Every developer
build shares one developer key, so no developer build can take the production
ID.

`pnpm self-host --origin https://<your-dev-host> --out dist/developer/<name>`
(`scripts/self-host.ts`) prepares an isolated self-hosted or developer Worker
deployment with a generated `wrangler.json`, access key, and matching unpacked
extension build. Building publishes or installs nothing; deployments always
require explicit authorization.

Hosted multi-environment deployments (such as Ventrilo's managed Cloud) pin a
commit of this repository from a separate private Cloud Ops repository that
supplies environment-specific `wrangler.json` bindings (`OAUTH_KV`, Durable
Object migrations, Firebase web config, and Custom Domains). Extension builds
can target release origins via `pnpm build:extension --environment <env>` or any
custom origin via `--origin <https-origin>`. See
[VERIFICATION.md](VERIFICATION.md) for cryptographic Chrome Web Store
verification.

### Two Ventrilo extensions in one profile

Isolated-world state is already per extension. Capture's MAIN-world page slots
(`ventriloAnimationScheduler`, `ventriloPopupRelay`, `ventriloUploadActivation`)
carry `contentRuntimeNamespace` (`extension/dom-capture/build.ts`): empty for
the production extension, whose names predate it, and `:<extension ID>` for any
other build. Every MAIN-world entry (`runPageScheduler`, `runPopupRelay`,
`runUploadActivation`, `retireMainRuntime`) takes the namespace beside the
build, so one extension never reuses, refuses or retires the other's runtime,
whatever source either was built from.

Both schedulers wrap the page's animation and observer APIs, so the later one
stacks on the earlier and sees its wrappers as natives. Page calls, frame
advancing and intersection delivery pass through both. While the document is
hidden a runtime normally ignores native resize batches, which are stale; it
advances resizes itself. A runtime installed on top of another Ventrilo runtime
(recognised by that runtime's exposed `resizeObserver` class) instead treats a
hidden batch as a prompt: it re-measures the batch's targets, delivers only
sizes that differ from each observation's last delivered size, and drops its own
queued entries for those targets. The batch's sizes are never trusted, because a
retired or exhausted lower runtime forwards stale native batches and a lower
runtime can deliver an entry it queued before the upper one's newer delivery.
Without this, the lower runtime's advance counted a resize its page never
received.

Limits: an observer the page created before a runtime installed is invisible to
that runtime, as for any late installation. When the upper runtime already
delivered a size, the lower one's next advance still counts that resize as
delivered although the page correctly receives nothing. Disposing the lower
runtime first leaves its wrappers as pass-throughs until the page reloads, which
disposal already requires, and reports the restore as a page replacement. Two
popup relays from different extensions active at once stack on `window.open`;
the lower one's cleanup then reports a failure. Production builds from before
this change do not expose `resizeObserver`, so a newer runtime stacked on one
keeps ignoring its hidden resize batches.

## Browser extension and rollout

The extension owns browser execution, capture, local file bytes and tab-group
leases. The legacy companion app-server execution, registration and recovery
layer is removed; `nativeMessaging` in `extension/manifest.json` now sits in
`optional_permissions` on store/non-local builds (promoted to required
`permissions` only in unpacked local CLI builds) and serves only the opt-in
local CLI bridge (`extension/native-bridge.ts`,
`extension/local-cli-control.ts`, `cli/native-host.ts`). Build and CI no longer
need a Codex executable. `pnpm build:extension` builds both extension and hosted
monitor assets; `pnpm build` also performs a Worker dry run. Neither command
deploys, modifies Access policy, installs a native host or deletes historical
cloud objects.

Production rollout follows the
[compatibility policy](AGENTS.md#production-compatibility). The current
extension declares its browser protocol at socket upgrade. Protocol 4 requires
account page exclusions at registration and the extension guard for the full
configured Worker origin. Bridge rejects a mismatch before registering the
browser or dispatching work. An incompatible attempt from the configured
extension origin with a current installation grant updates that installation's
latest protocol attempt. The existing authenticated HTTP grant check can report
a typed mismatch to the extension, and older builds continue to report through
their refused WebSocket upgrade. Diagnostics appear in MCP discovery and Monitor
Settings for authorized offline installations. A successful socket registration
clears the attempt. The extension pauses automatic reconnect for a typed
mismatch in its Chrome session and can recheck on toolbar click or reload.
Hosted monitor writes require the live viewer's account generation. Deploy the
compatible Worker before an extension that depends on it, then refresh the MCP
catalog for new tools and schemas. Prelaunch developer IndexedDB versions 1/2
require an explicit reset. Builds preserve existing storage.

Capture keeps its existing current-view, document/ancestor identity,
unavailable-region, input dispatch, finite budget and cleanup contracts.

The private packaged `maintenance.html` page belongs to Extension and imports
only its bundled `maintenance.ts`, with no application-zone dependencies. It is
not web accessible and adds no permissions, manifest, Worker, MCP operation or
service-worker behavior. Native address-bar navigation can load a read-only
preview. A preview fragment associates one operator-supplied artifact SHA-256
with a random nonce and five-minute expiry in one bounded localStorage record;
this is an intended target, not proof of loaded background bytes. The matching
reload fragment requests only this original extension's public runtime.reload. A
same-origin Web Lock serializes requests. A consumed/expired/mismatched nonce or
active public offscreen context refuses; the nonce is consumed and URL fragment
removed before dispatch, preventing automatic replay. Current page and
hash-change navigation both use the same validator. The title/status expose
helper JavaScript readiness or reload-requested, never reload-completed. The
operator must establish exclusive controller ownership/pending0 before use and
verify the actual MCP affected path afterward. Offscreen absence alone is not
global idle proof, and the offscreen document stays open for up to ten seconds
after the last page image (until the next service worker start, if the worker
stopped inside those ten seconds), so a reload requested sooner is refused.
Existing Extension/Tooling dependency rules already cover these paths; no
boundary changes.

Onboarding E2E uses the built extension and an SDK client against a local
Worker. Its harness reads binding definitions from `wrangler.json`; only the
test entry supplies the fixture Firebase certificate.

Unit tests (`tests/`, `node:test`) cover pure Capture logic and run in
`pnpm check`; the `tests` zone may import any zone's modules. Evals measure
screenshot fidelity and action accuracy on request; they are not part of
`pnpm check` and gate nothing. `evals/fidelity` compares Chrome's own screenshot
of 200 live sites with Capture's `seePage` image of the same tab, using the
baseline page-snapshot benchmark's pixel metric. For a grid of points on each
captured view, it also compares the element the click path resolves and
validates (Capture's `resolveViewPoint`, which sends no input) with the element
the image shows there, and checks that the same view is refused, or still
resolves to the same element, after the live page scrolls. Its eval extension is
the built product extension with the service worker replaced by
`worker/service-worker.ts`, which imports only Capture's public entry and
exposes image observation, the snapshot observer (`observeTopSnapshots`, which
receives each see_page and action top-document render request, not monitor
captures; every snapshot carries its captured element IDs) and point resolution.
Its eval-only `worker/hit.html` loads the exact SVG markup the renderer draws as
a document to hit-test it; the product never does. Tooling builds it with the
same document-runtime identity as the product bundle
(`scripts/extension-defines.ts`). The Node runner owns browser launch, masking
and scoring; it uses the `playwright` library, not a test runner. See
`evals/fidelity/README.md` for the method and limits.

`evals/capture-paths` drives the other image paths the same way: `seePage`,
`findText`, `writeFields`, `clickSequence`, `uploadFile` and the monitor's
capture, on a local fixture page and on live sites, in a foreground tab and in a
background tab that was never shown, at a chosen device pixel ratio. Its eval
worker exposes those Capture functions and opens, inspects and screenshots tabs
only through extension APIs; the Node runner drives Chrome over the DevTools
protocol attached only to that worker, because a page a debugger client attaches
to reports itself visible and so could not be a hidden background tab. Having no
account, the worker tells page privacy that nothing is excluded, as a connected
product worker learns from its account, so that background tabs are served.
Results are validated against the eval's own structural schemas. See
`evals/capture-paths/README.md`.

Browser tools include `connect`, `get_activity`, `recover_activity`,
`update_activity`, `browsers`, `tabs`, `see_page`, `find_text`, `reload_tab`,
`navigate_tab`, `click`, `click_points`, `scroll`, `open_link`, `close_tabs`,
`write`, `write_fields`, `click_sequence`, `press_key`, `run_steps` and
`attach_file_to_page`. Image page results contain an image and short
view/URL/title metadata once; explicit text observations return text, scope and
omission/limit metadata without an action view. Errors identify whether input
was sent, not sent, or uncertain. Bridge contracts carry only these operations;
source DOM and rendering types belong to capture. Image page metadata reports
`settling: settled | changing`. Capture samples visible geometry, content,
scroll positions and resources at 50ms intervals, requiring 250ms without
observed changes, with a two-second limit per document inside the shared
15-second composition budget. A document that keeps changing remains capturable
and explicitly reports `changing`; this is not application readiness. Changes
during collection or rendering also mark the observation `changing`.

Bridge owns account-scoped discovery and explicit per-installation routing.
`browsers()` lists healthy current connections with browser UUID, extension
version and the current Monitor nickname. Agent discovery uses
`Chrome · <short ID>` if the nickname is absent or equals the automatic
email-derived name. Names are display text and may repeat. Targeted browser
tools require `browser`, and MCP echoes that ID in successful metadata.
Extension creates one UUID in `storage.local`, never sync storage or an
email-derived key, and includes it with its version in the socket registration.
The toolbar shows a short ID; native Chrome profile names are not reported.
Profiles with the same authenticated account coexist. The browser ID is an
address, not authority: authenticated account/Origin checks remain separate.
Unknown/disconnected IDs never select another socket.

Socket attachments retain account owner, browser ID, extension version,
connection start, declared features, data generation and acceptance state across
hibernation. Required fields are validated against the current protocol; there
is no fallback to older socket tags. Only a matching generation acceptance
enters the connected browser map. Heartbeat expiry, chunk validation, response
correlation and disconnect cleanup remain scoped to the original socket. A
duplicate live installation ID is rejected without replacing its connection.
Malformed attachments are closed explicitly, preserving valid peers. The
eight-command account budget remains shared. Extension validates each command's
browser ID before dispatch. Capture receives local tab/view identities and does
not own browser selection. Each browser tool also requires its explicit task
activity ID. Unknown or disconnected profiles are rejected; there is no implicit
default profile.

Chrome permits an empty last-committed Tab.url during initial navigation.
Extension preserves that missing URL as the existing empty metadata string while
retaining the tab and its peers. Capture rejects a missing/empty committed URL
before URL parsing or source injection. A pending navigation URL is not
substituted for the current document; normal HTTP(S) and document identity
checks remain at Capture.

`find_text(tab, query)` owns a single transient operation in Capture's existing
per-tab lock. Bridge owns strict input/result schemas; MCP describes native
selection effects and returns a fresh image plus required `find` metadata.
Capture's page runtime uses native case-insensitive forward matching with
wrapping from the current selection. It keeps the native scroll for an accepted
match, requests the native element reveal for offscreen owners and controls, and
aligns an accepted text fragment inside exposed client scrollports where their
axes are known. When exact range bounds are unavailable, it can use native owner
reveal while still reporting unavailable visibility. A skipped private match
restores changed scroll offsets in its document and cancels pending smooth
scrolls along its scroll path before matching continues. It never resets the
cursor to a document edge, restores editor state, activates the tab, adds a
custom matcher or retains search history. Search can change selection, emit page
callbacks and close pending typing/format state, even when caret endpoints could
otherwise be restored. API/reveal failures preserve known or uncertain effect
status; a later observation failure retains the find summary.

Capture requests immediate delivery at all six existing script-injection sites,
including identity enumeration/publication, page commands, scheduler, popup and
upload activation. It does not wait for Chrome's default document_idle/load
scheduling. Early incomplete DOM/layout remains explicitly unavailable; delivery
is not readiness, user activation or cancellation. Existing exact-document
validation, ancestor guards and cleanup remain mandatory.

An injection settles only when every targeted document answers, and a document
can stay unanswering indefinitely (an active ad-sync frame did, while every
other frame answered). Every page injection is therefore raced against the
envelope of the operation running on its tab: `exclusively` registers one, and
each phase budget replaces it. Expiry is the operation's budget exhaustion; the
losing injection is not cancelled. Pictured documents are read one frame at a
time, so an unrelated document cannot hold a read. Identity publication lists
the parent's child documents with `chrome.webNavigation.getAllFrames`, which
injects nothing, and asks each child separately within 2 seconds (measured
answers: median 7 ms, maximum 196 ms over 433 frames on 12 frame-heavy pages). A
child that does not answer or cannot be injected publishes no identity, so only
its owner becomes an unavailable region. Find's complete-scope claim uses a
bounded all-frames listing and is reported unconfirmed when a document does not
answer. This needs the `webNavigation` permission.

Capture shares the same all-owner Window→nonce→Chrome document identity
handshake between painting and search. Capture selects painted frame owners;
search binds all discovered direct iframe owners, including offscreen owners and
those in permitted shadow roots. Each binding has its own publication ID so
delayed messages cannot cross recursive binding rounds. Root documents are
searched before their reachable iframe descendants. Each descent validates the
original parent owner, its Window and nonce, and every ancestor's exact current
Chrome document ID. URLs and DOM indexes never establish ancestry. A lost
bounded child can make coverage incomplete while a surviving parent remains
usable. Discovery visits at most 20,000 source nodes per document; search is
limited to 32 documents and depth eight inside the existing non-renewable
15-second operation budget. Native synchronous work and native completion
promises are not hard-preemptible; neither the operation budget nor the bridge's
response deadline is cancellation.

Capture observations use sampled source signatures for settling and retain an
explicit capture-started flag for collection/cleanup ordering. They do not
subscribe to DOM mutation counts. Frame bindings own their message listener and
expose only `stopListening` for unsubscription; stopping delivery preserves the
owner/identity/shadow snapshot needed by later validation and native ranges. The
coordinator creates fresh capture budgets at each operation's existing start
point and shares the same object through recursive/final captures. These are
Capture-internal responsibilities; serialized helpers stay inside the injected
page body and existing import/dependency boundaries are unchanged.

The source find session keeps its original DOM Range or native-control value
offsets only through the final capture. Original range/text, field value/focus
and offsets revalidate before reporting current native visibility. Search
listeners, timers and references release on all exits, pagehide or expiry;
cleanup failure remains an operation failure. Capture's normal frame routing and
unavailable-region input guards are reused without weakening them. Native
visibility means current source exposure/clipped geometry, not proof that the
image draws the glyphs. Native range fragments are measured per intersected text
node, bounded by 20,000 visited nodes and 64 rectangles inside the collection
deadline. Each reuses measurement's text clip for its composed paint owner,
including that owner's own overflow; a display:contents owner contributes no box
clip. Unknown ownership or exceeded bounds report unavailable. Native control
matches retain their control-box bounds. Missing match identity or an unknown
paint owner is unavailable. Composed-parent traversal recovers closed slot
assignments through the existing Chrome shadow-root access and native
assignedNodes identities, cached only for the current measurement. Slot-owner
discovery shares the collection deadline and caps visited elements plus assigned
nodes at 20,000 per closed root; exhausted bounds fail explicitly. An
uncapturable ancestor is reported as `unavailable`; hidden or offscreen text is
distinct from no match. Exposed match fragments are projected through the
captured ancestor geometry, clips and unavailable regions; changed ancestor
geometry invalidates the result. The required result reports
`searched_documents`, known skipped `unavailable_frames`, the
`first_unavailable_reason`, `scope_complete`, and any `reveal_error`. Confirmed
pre-native child admission failures are local only after cleanup and surviving
ancestor validation. Completeness is true only for a miss when the final Chrome
document inventory equals the searched set, each searched document's final
native owner/Window census contains no new owner, and no known owner was
skipped. Removed documents conservatively prevent completeness; a first hit does
not claim whole-tree coverage. Frames can change between sequential
measurements. The tool uses the current browser protocol.

Malformed all-frame publisher results supply no identity. Missing/ambiguous
nonce ownership becomes a bounded unavailable region rather than allowing an
unrelated frame to veto the whole capture. Shared publication infrastructure and
cleanup failures still stop the operation.

The temporary phase78 diagnostic carries optional per-call timings through the
existing page response into MCP result `_meta` (`ventrilo.ai/timing`), excluded
from image/text content. Capture measures its total envelope and sums separate
document-measurement and render intervals across the attempted frame tree,
including a failed child interval when the parent can remain usable. `documents`
counts attempted frame captures, including children labeled unavailable. Single
actions also measure the outer pre-dispatch guard interval (including the
existing 100ms revalidation delay) and native input/dispatch interval;
associated-tab work and inner write/upload validations belong to that input
interval. Render time includes its offscreen lifecycle. Batch and read-only
results omit these two action intervals. Extension execution ends before
serialization/chunk sending; the bridge envelope includes its HTTP command/body
round trip, and `ventrilo.ai/mcpHandlerMs` ends at MCP result construction.
These nested intervals are not additive and do not isolate network time or
host/SDK delivery. Failed captures have no page timing packet; MCP still times
handled browser errors. The extension and Worker keep no timing history or
timing logs; ordinary caller logs can retain response metadata. Timings never
change readiness, guards, budgets, input, cleanup or observation policy. A
compatible Worker must deploy before loading the instrumented extension; older
extensions remain supported and simply omit page timings.

The source-only click81 refinement adds seven optional duration fields without
changing existing timing meanings. `clickSchedulerMs`, `clickPopupStartMs`,
`clickSourceMs` and `clickPopupFinishMs` wrap the four existing sequential
injection awaits, including Chrome delivery and result validation. The last two
stages retain the existing dispatch-result and cleanup handling. `clickPageMs`
measures synchronous `clickPoint` entry through the existing relay leave/cleanup
event, before receipt construction. `clickPageValidationMs` sums the initial
point/signature checks and repeated click-target checks; `clickPageEventsMs`
sums explicit event dispatch and focus/caret envelopes, including synchronous
site handlers and the caret helper's internal work. These two page subtotals do
not overlap, are nested inside page total, and do not account for every page
instruction. Source-command remainder is not pure Chrome/network overhead: it
also includes outer injection/function work and serialization. Error paths omit
these new successful-click fields rather than inventing zeros. The internal
clicked receipt and injected function change together; the wire fields remain
optional for old extensions. This refinement requires a newly approved
compatible Worker before extension load. Source availability does not establish
which revision is loaded.

### File transfer checks and webpage attachments

MCP owns tool registration and guidance. Files validates input and computes
checksums through its public entry, with Zod as its only dependency. The
standalone checksum tools exist to isolate transfer problems during development.
MCP registers them only for a configured developer hostname and an explicit
`FILE_TRANSFER_DIAGNOSTICS` opt-in. The
[developer build switch](README.md#file-transfer-diagnostics) sets that binding.
When absent, discovery and direct calls share the ordinary catalog without the
diagnostic tools. Both diagnostics require a tracked session and return a
metadata receipt from the Worker with no browser or reusable file handle.

- `checksum_chat_attachment(file)` takes ChatGPT's attachment reference through
  `openai/fileParams`. The reference contains `download_url`, `file_id` and
  optional `file_name` and `mime_type`. Files validates the input, enforces
  standard HTTPS without a custom port or embedded credentials, and checks the
  hostname against a fail-closed attachment CDN allowlist (defaulting to
  `files.openai.com` and `.oaiusercontent.com`, overridable via
  `CHAT_ATTACHMENT_ALLOWED_HOSTS`) before making one request with a 15-second
  deadline and streamed 10 MiB cap. It rejects redirects and omits
  authentication. It holds the original bytes in memory for the invocation and
  returns metadata, size and SHA-256. The receipt reports the declared MIME type
  and the origin's `Content-Type` separately. Each is an assertion about the
  format. Errors preserve their cause internally and expose bounded, URL-free
  messages.
- `checksum_local_file(file_name, content_base64, mime_type?)` takes original
  bytes that a local executor reads and encodes. Orchestration passes those
  bytes directly to MCP. Files validates canonical base64 and enforces encoded
  and decoded size limits. The receipt has `file_id: null` and
  `response_content_type: null`. The Worker makes no outbound request.

All file formats share the byte path. To verify hosted attachment delivery,
compare a receipt from an actual ChatGPT attachment with its known checksum.
Verify local executor transfer with a separate receipt for the same local bytes.
Monitor retains the internal operation values `receive_file` and
`receive_file_bytes` in activity records.

`attach_file_to_page` also takes `file: { file_ref }` for a prepared upload,
which serves hosts where the model authors every tool argument and so cannot
pass bytes without transcribing them. `prepare_file_upload` admits the task and
records the declared name, size and SHA-256 in
`src/browser-bridge/file-uploads.ts`, an in-memory store owned by the account
Durable Object. It returns a `file_ref` and an upload link
`/file-uploads/<object id>/<token>`. The object ID routes the public request
without naming the account, as the uninstall report does; the 256-bit token is
the only credential. Composition routes that path before sign-in.
`routeFileUpload` accepts `POST` or `PUT` without an `Origin` header. It first
asks the object whether the link accepts a body of the stated length, and
forwards the body only then: a forwarded body that goes unread drops the
sender's connection instead of answering it. An unknown, used or wrongly sized
upload is therefore refused unread. Files' `readDeclaredFileBytes` stops at the
declared size and keeps the body only when its size and checksum match, so the
link can deliver nothing except the file a signed-in agent already described.
The route has no read method and a link takes one successful upload.
`attach_file_to_page` borrows the bytes for its own task, one attachment at a
time, then follows the direct-byte path below unchanged. When the browser
reports that the attachment attempted no input, MCP returns the bytes for
another try; any other outcome, including an unknown one, spends them, so input
is never replayed. Returning or spending them needs no task admission, so a Stop
that arrives meanwhile does not lock a reference; a reference whose outcome was
never recorded stays locked until its deadline. The attachment path is otherwise
unchanged, including both checksum checks; the extension and the wire contract
are unaffected. The bytes exist only in that object's memory: at most four files
and 20 MiB of declared bytes wait, each for five minutes, and its expiry timer
keeps the object in memory for that time, which relies on the runtime not
evicting an object with a pending timer. Dropping a reservation, by expiry or
data deletion, also cancels an upload still being read. The receive route
answers before the account-deletion check, so a link reveals nothing about its
account. Eviction, expiry, data deletion or a spent reference yield an explicit
unavailable error, and a borrowed or unrecorded one an in-use error; the agent
prepares again. Nothing is written to Durable Object storage, KV or the
extension before attachment.

`attach_file_to_page(browser, view, x, y, file)` takes original bytes through
the local-byte schema and sends them to the selected extension in the same call.
The live webpage may begin uploading as soon as it receives file input. The
public tool uses the existing Bridge wire operation `upload_file`. MCP computes
its size/checksum before dispatch; the extension verifies them again before
consuming the view. Capture uses the existing frame routing, ancestor-document
validation, 100ms point validation and per-tab operation lock. Native file
inputs and explicit native labels resolve directly. Other pictured controls use
the same checked pointer/mouse dispatch as click, once, to discover the exact
native input they synchronously activate. Capture's serialized `upload.ts` relay
runs in MAIN: it temporarily scopes `HTMLElement.click` and
`HTMLInputElement.showPicker`, and cancels native file-input click defaults,
only during that synchronous activation. A mounted input sends a scoped DOM
event from the input itself. A private event on the pictured control carries a
detached input as the target of one changed touch in a `TouchEvent`. The private
event preserves the native reference across worlds and shadow roots even on
Chrome versions that retarget `SubmitEvent.submitter` to the shadow host. The
isolated capture world listens during the checked click and preserves the
input's connected state for revalidation. It rejects a mounted input removed
after activation. The relay carries only the activated node. The page markup and
file bytes stay outside the relay. Zero or multiple distinct activated inputs
fail without attaching bytes. Asynchronous activation, cached picker methods
that produce no observable native input click, and custom drop behavior remain
unsupported. The relay restores each original method in synchronous cleanup,
preserving and reporting any page replacement instead of overwriting it. Lost
activation or cleanup results stop attachment. The isolated prepared input is
operation-scoped; operation cleanup, trusted pagehide or a 15-second expiry
releases it and the relay. Ancestor documents are revalidated after activation,
and the bound input, local hit and pictured layers validate again before
attachment. Preparatory click failures and failures after a successful
activation report uncertain input, even when no file was assigned. This logic
stays in Capture; MCP only describes the upload control contract.
`.dependency-cruiser.mjs` registers the upload relay beside the other serialized
capture modules.

Transparent native file inputs retain internal identities and visible bounds, so
a transparent file-input overlay can route to its actual source node. Hidden
ancestor trees remain excluded from capture. Selected-file metadata participates
in source fingerprints; a file input without an ARIA, title or label name is
named by its selected file names rather than a fake path.

The page constructs a File from validated bytes, assigns a DataTransfer
FileList, checks the retained selection and dispatches ordinary untrusted
input/change events. Local target, association, enabled state and pictured
layers are checked before assignment and each event. There is no picker,
filesystem read, debugger permission or file-URL permission in this execution
path. Files are bounded to 10 MiB and remain subject to existing request/capture
deadlines. The response adds `attached_file` (name, size, SHA-256) to the new
view. This confirms native selection and event dispatch, not server acceptance.
A website can upload or parse immediately, reject the file, clear its selection,
require trusted events, or keep working after capture. Errors after assignment
remain uncertain and must not be blindly replayed. The tool does not issue a
separate form submission; activating the control or dispatching file events can
trigger site behavior.

On 2026-10-27 a developer experiment on the Drivemode Lever application verified
both native picker selection and the byte-based FileList path. The latter
transitioned from analyzing to success with isTrusted=false input/change events;
the browser-side checksum matched the 136,629-byte local PDF. No application was
submitted. This is evidence for that native-input mechanism on that page, not a
claim of universal upload-widget compatibility.

The complete deployed MCP path was subsequently verified under the former tool
names after rebuilding and reloading the extension. Codex's model-facing catalog
still omitted `upload_file` and `receive_file_bytes`, while an authenticated
tools/list request to the same configured endpoint advertised both. A developer
script in the existing authenticated browser session sent a real tools/call
`upload_file` request to /mcp. The production server, account-scoped bridge and
extension returned HTTP 200, a new view/image and attached_file with the exact
source size/checksum. The returned image showed analyzing with
settling=changing; a subsequent see_page showed success with settling=settled.
The application was not submitted. This verifies production MCP execution
through a scripted client, separately from exposing the tool in Codex's
model-facing catalog. Browser scripting/CDP was the experiment's client, not a
dependency of Ventrilo's upload implementation.

The experiment also encountered the CDP observer's default three-second command
timeout after input had occurred. Inspect the live selection and application
state before any further input; an observer timeout does not establish failure.
An explicit longer CDP observation deadline allowed the complete response to be
collected. To diagnose stale discovery, compare the authenticated endpoint's
tools/list with the host-visible catalog before changing upload code.

Capture owns one current view per tab, up to 16 tabs, expiring after two
minutes. An action consumes its view; the following capture supplies the next
reference. The view keeps source identities, visible frame geometry and
unavailable-region reasons internally, without images or activity history.
Navigation, expired views, moved targets and changed frame ownership produce
explicit errors before dispatch when detectable. Each document retains the
captured overlapping layers in composed DOM order, including geometry and
ancestor hit-testing styles. A coordinate action compares the layers at that
point before accepting its live target, so a removed popup cannot silently
expose an underlying target. Validation covers the local point and its
ancestors, rather than rejecting unrelated changes elsewhere. The point must
validate again after 100ms before dispatch; coordinates are never relocated.

Captured and current target geometry includes separate CSS boxes and directly
owned text Range fragments, measured with composed shadow/slot ownership and
text clipping. Text overflow clips apply independently of the owner's CSS box;
`display:contents` uses ancestor clipping because it has no principal box.
Fragments are not unioned or padded. Native hit ownership and pictured-layer
validation still apply; these rectangles do not reproduce every fringe of
Chromium's native hit testing.

Visible iframe owners in document and shadow roots are matched by native window
identity on browser-delivered messages scoped to per-capture nonces, matched to
Chrome injection frame/document identities. Listeners are removed at measurement
cleanup. Their documents are measured recursively, rendered separately and drawn
in place of their owner elements with content-box geometry and clipping. The
same observed frame mapping routes top-page coordinates through nested frames.
Input revalidates each ancestor owner and the final source target. Frame
ownership is a per-owner available/unavailable result. Protected extension
frames, missing or ambiguous identities, unsupported transforms, viewport
mismatches and child-document capture failures become opaque, labeled
unavailable regions over their parent's image. The parent supplies a
conservative visible rectangle and clipping; the source frame is never blanked
or rewritten. Other regions remain usable. Routing rejects points in unavailable
regions before any input, including nested coordinates, and rejects a live
unavailable frame even after it moves. Existing live target, ancestor ownership
and document checks prevent input through a new overlay. Child navigation is
contained to its frame; top-document capture/navigation failures and shared
integrity or cleanup failures remain whole-page errors. No frame identities are
guessed and no alternate screenshot driver is used. Composition is bounded to
depth 8, 32 documents, 32 megapixels and 15 seconds before each render;
depth/document limits make the affected child unavailable, while global
time/pixel budgets remain whole-page errors. Existing source/resource and
transport deadlines also apply. Frames are sampled sequentially, not as an
atomic browser snapshot.

Click uses one page pointer/mouse event path; events are untrusted. Scroll moves
80% of the hit container viewport along one axis. After ordinary click, scroll,
write or upload input, capture immediately observes the current document inside
the shared 15-second operation budget started before dispatch. Whole-tab loading
status does not gate observation or reject an otherwise valid capture. Capture
retains its bounded geometry/content sampling, document identities, frame
ownership and cleanup. A returned view describes the document observed during
capture; a navigation triggered by input may commit later. The caller evaluates
its application postcondition on the returned image and can explicitly obtain
another observation within its own budget. Navigation that invalidates capture
remains an explicit error with input-dispatch status preserved; no action or
capture is silently retried. Subsequent input revalidates its pictured document
and target. A trusted pagehide disconnects the page's active observation and
invalidates its retained view, including for documents retained in the
back/forward cache. Popup relay hooks are restored synchronously on click
completion or pagehide; a lost relay result remains an explicit failure. The
separate reload operation uses Chrome's normal tab reload with cache enabled,
inside the same per-tab operation lock as capture/input. It requires a
measurable HTTP(S) top document, invalidates the tab's previous view before
dispatch, and observes loading followed by completion with a 20-second deadline.
Tab closure, failure to observe a different top document, or inability to
capture the result is an explicit error; there is no retry. Temporary tab
listeners and the deadline timer are always removed. Reload can lose unsaved
edits, and Chrome or the application may restore form values. Completion and the
resulting image do not establish app readiness.

The standalone MCP `drag` requires the `pointer-drag` socket capability. It
consumes a current view and binds the start and destination before pressing the
primary button. Capture rejects top-document paths crossing frame bounds,
including unavailable regions between move samples. The page rechecks the live
hit, source and viewport for every pointer and compatibility mouse event. Moves
advance by at most four CSS pixels per axis with a yield between positions. A
canceled pointerdown suppresses the mouse sequence. Interrupted input can have
effects, even with pointer cancellation and mouse release. Never replay an
uncertain gesture. A completed gesture supplies a new image for checking the
result. It does not send a click or emulate native capture, HTML drag events or
trusted browser input.

`write_fields` accepts one to eight native text or number fields pictured in one
view. Capture binds every original document, element and selectable native
capability before focus, rejects duplicate fields, then applies the existing
native write path sequentially. Untouched targets retain their original
fingerprints, geometry, layers and ancestor checks; no target is routed again
after input. The private original captures remain available only under the
consumed view's per-tab operation lock and a non-renewable 15-second lifetime,
then release on all exits before one final capture. A changed target or
unsupported field stops the batch, preserving per-field sent, not-sent or
uncertain input and any prior effects. An ordinary partial failure can return
final evidence; unavailable cleanup or composition prerequisites return no new
view. Dispatch receipts do not prove application acceptance. Existing
single-field writes still discard their capture before insertion. MCP and bridge
own the strict batch schemas and result transport; Capture alone owns binding,
native input and cleanup.

`click_points` accepts one to eight points simultaneously pictured in one view.
It shares `write_fields`' existing per-tab batch runner, original-document
bindings, non-renewable 15-second retention, ordered dispatch receipts, cleanup
and single final capture. Its public point receipts keep their own names; the
existing field contract remains unchanged. Every click uses the ordinary
scheduler, popup relay and pointer/mouse path, with the same 100ms pre-dispatch
revalidation, frame ownership and per-event target/layer guards. Clicks retain
the original capture only within that batch. A later action cannot bind or
retarget a newly revealed control. Repeated points are allowed only while the
same original target and its captured state still validate; changed checkboxes,
labels or layout can stop a later click. Relayed background tabs are reported on
the final page as for ordinary click. Shared popup cleanup failure suppresses
the final observation and preserves the cause and any earlier input receipts. No
click is retried or redirected. Existing single-click/write behavior and capture
quiet policy remain. This is an undeployed candidate requiring a compatible
Worker, catalog refresh and matching extension before live use; removing
intermediate observations has no measured task benefit yet.

The page decides how many `window.open` calls a click relays, so Capture bounds
the background tabs it opens for them (`dom-capture/popup-limits.ts`): four per
click and eight per operation, the latter shared by every click of one
`click_points`, `run_steps` or `click_sequence` call. A relay reply over either
count is refused whole before any tab is created. The click stays reported as
dispatched and tabs opened by earlier clicks stay reported. Every tab creation
first rechecks the operation's 15-second budget, for a single click as for a
batch.

`click_sequence` accepts one to eight click targets under the same operation
lock and non-renewable 15-second budget. Only its first target may use current
pictured coordinates. Named targets use the exact whitespace-normalized semantic
label of a uniquely hittable captured control in the same top document. Names
can include ARIA/title labels; they do not assert that words are painted or the
application is ready. The resolver considers captured rectangle centers and
requires the intended control to own the selected hit, without crossing an
independent nested control. Intended node, label, fingerprint, geometry and hit
ownership revalidate before and during input, alongside existing layer,
unavailable-region and document checks. Each next name binds against a fresh
capture; intermediate rendering remains unchanged. Missing, ambiguous, covered,
unsupported or changed targets stop without retry, returning ordered dispatch
receipts and a current observation when cleanup and budget permit. Names do not
cross child documents or top-document navigation. Existing single and
simultaneous-point tools retain their contracts. MCP and Bridge own strict
transport schemas; Capture owns resolution, input and cleanup. Dependency
boundaries remain unchanged.

`press_key(browser, view, x, y, key)` sends one key to the pictured element. It
reuses the single-action path: the same routed point, 100ms revalidation, frame
ownership, unavailable-region and layer guards, operation lock, capture budget
and fresh observation as click. Capture's page runtime chooses the recipient
from the pictured hit: its editing host, else the nearest composed ancestor that
takes focus (`tabIndex >= 0` or a `tabindex` attribute), else the hit itself,
whose events still bubble to document handlers. A focusable recipient that does
not own focus is focused first; if that changes the hit or the layers at the
point, the key is not sent and the outcome is reported uncertain because focus
has moved. Selects, frames and disabled or inert targets are refused before
input. The string keys are Bridge's `PAGE_KEYS`: Enter, Escape, Backspace,
Delete, the four arrows, Home, End, PageUp and PageDown, each sent as `keydown`,
`keypress` for Enter only, and `keyup`, with the legacy `keyCode`/`which` pages
still read.

Standalone `press_key` also accepts an event object on an extension advertising
`editor-events`. A lowercase letter or digit shortcut, optionally with
modifiers, dispatches keydown and keyup on the pictured owner without taking
focus or emulating a native default. A shortcut with `focused_editor: true` or a
`{paste: text}` event requires the pictured editing host to own focus. For
canvas editors a completed standalone click can also bind a same-origin
about:blank frame's focused editable textbox. The same frame and document must
own focus throughout. A non-control click over one pictured canvas can move
focus from the frame's unedited body to the textbox. Retained textbox focus
qualifies only when the canvas's immediate parent contains the clicked target
and the frame, excluding the body and document root. The binding rechecks this
relationship, original point, target state, identities, lifetime and
sensitive-entry policy. Focused shortcuts stop before keyup if the frame,
document or focused editor changes. Ordinary shortcuts observe native field
focus changes like control keys. Paste supplies one plain-text event in the
editor's realm. It never accesses the system clipboard or retries an uncancelled
event. Dispatch establishes no application effect. Check the returned page.
Cached callers and batch keys keep their original string contract.

Key events are untrusted, like click's, so Chrome performs no default action for
them. After an uncancelled `keydown` whose recipient still owns focus, Capture
performs the defaults it can reproduce: Enter follows HTML implicit submission
in the input types HTML names (text, search, URL, telephone, email, password,
number and the date and time types; the first submit button in tree order is
activated, a disabled one blocks submission, and a form without one is submitted
only when at most one field blocks implicit submission), activates a button,
link or `summary`, and inserts a line break in a multi-line editor; Backspace
and Delete use native `delete`/`forwardDelete` in an editable field. Every other
key is events only: arrows do not move a native caret, change a native select or
scroll. Tab, Space and printable keys are not offered, because focus traversal,
activation and text entry cannot be reproduced this way; `write` enters text. A
handler that cancels the key, moves focus or removes the control suppresses the
default. A page that requires trusted input ignores the key. This path has no
popup relay, so a window a link or key handler opens is subject to the popup
blocker and is not reported. Backspace, Delete and a line-break Enter act at the
caret, so they are refused before input unless the editor already owns focus
from a click or write. The editing defaults use `execCommand`; whether every
rich-text editor's own model observes them is not established. An editing
default the browser declines is an explicit error after dispatch. The debugger
permission, which would supply trusted keys, is not added. The key sequence and
legacy codes match the original form-filling controls.

`run_steps(browser, view, steps)` runs one to eight ordered click, write and key
steps against one view and observes once. It is `click_points` and
`write_fields` generalized, not a second runner: the same per-tab batch runner,
original-document bindings, non-renewable 15-second retention, ordered dispatch
receipts, cleanup and single final capture, with click and write steps mixed.
Write steps keep the batch's native-field requirement and each field is written
at most once; a click may precede the write of the same field. A key step
carries no coordinates and cannot be first: it binds to the routed point of the
step before it and goes to that step's target as `press_key` would send it. That
step's own input may have changed the target's value or what covers its point,
so the key requires the same connected source node and unchanged frame owners
instead of the pictured state. A click outside an editor may move focus; Capture
compares the document's focus owner with the one the click recorded before its
events. Focus moved to a light-tree ancestor or descendant of the exact element
under the click receives the key. Focus moved to any other element is treated as
a control the view never pictured, whether a menu or dialog the click opened, a
sibling inside the same component or an input inside a shadow root; no wider
definition of the clicked control exists. For those the key is refused before
input, and is not sent to the clicked control either, which would take that
focus back. Focus the click left unchanged is not followed. A click on a field's
label records no focus owner, so a key after it goes to the label and performs
no default; nothing else is relaxed, and no step binds a control the original
view did not picture. A step that moves or replaces a later target stops the
batch there. Scroll is excluded because it invalidates every later pictured
point; there is no wait step.

`run_steps` also accepts semantic `label` targets (with `tab` directly or
`view`), `{ action: "read_text" }` intermediate steps (recording `PageText` on
that step's receipt with `input: "not_sent"`), and `observe: "text"` (also
available on `click`, `write`, `write_fields`, `press_key`, and
`click_sequence`). When `observe: "text"` is selected, Capture runs a brief
post-action settle and returns `PageText` immediately while Monitor continues
capturing screenshots asynchronously after the response. Label resolution checks
`aria-label`, `aria-labelledby`, `title`, `<label>`, and `placeholder`, matching
exact control names first and falling back to unique case-insensitive names with
trailing `:`/`*` stripped (and filtering to editable hosts on `write`). All new
request/response fields remain optional on protocol 4; roll out the Worker
before the updated extension.

For tracked `/command` calls, `AccountBridge` folds the Monitor invitation and
latest activity control state into internal DO response headers
(`X-Ventrilo-Invitation-Offered` and `X-Ventrilo-Activity-Control`) so
`claimMonitorInvitation()` completes without a second DO RPC.

Bridge owns `PAGE_KEYS`, both input schemas and the `run_steps` result. This is
an undeployed candidate: unit tests cover the schemas and the page-side key
contract against fakes, and no live page has exercised it. Fewer round trips
have no measured task benefit yet. One boundary changes: Capture's `messages.ts`
and serialized `page.ts` take the `PageKey` type from Bridge's public entry,
type-only as `text.ts` already does; `.dependency-cruiser.mjs` registers both.

MCP marks each page image block with `_meta["codex/imageDetail"]: "original"`
and reports the PNG's own `image_width`/`image_height`, read from its header in
`src/mcp/page-image.ts`. Codex otherwise resizes a tool image to its default
detail budget (2048 pixels and 2,500 32-pixel patches in its current source),
and pictured coordinates are the image's own CSS pixels, so a resized copy
displaces every target. Hosts that ignore the hint, models without original
detail and images beyond the original-detail budget can still be resized; the
reported size lets a model detect that and scale. Ventrilo does not resize or
remap.

Write replaces one native text or number field or DOM contenteditable editor,
including inside open or closed shadow roots, through one document-scoped
insertion path that never uses the system clipboard. An explicit single click
can establish ownership beneath a persistent control overlay. Capture pins the
original hit identity, state, clipped geometry, shadow-root ownership and
initial deep focus before checked dispatch. The normal resulting page capture
records its captured native focus owner. Finalization requires a changed focus
identity, the same unchanged hit/document/point, and the same captured and
current visible, enabled, writable native editor. This measures keyboard
ownership across the click and capture; it does not infer which application
callback caused focus. Missing or changed ownership preserves click success
without granting an editing association. A click on an already-focused editor
does not establish a new association.

The fresh returned view privately retains that exact hit/editor binding with the
original nonrenewable two-minute expiry. Read-only recapture can carry it;
intervening input consumes it. A later single write rechecks the exact hit,
document, editor state, focus, roots and geometry, then reuses associated-field
paint/unavailable guards and ordinary native selection and insertion.
Hidden/off-point fields and native bad-input text that value alone cannot expose
create no proof. Write never clicks or guesses another field; focus without the
original checked transition cannot establish ownership. Batch writes remain
direct-native only.

Capture stores the focused native node and its private state only inside the
existing document capture. Stable WeakMap identities survive successful
recaptures; a per-namespace nonce prevents proof reuse after retirement or
failed observation. Native values, including password contents, are compared
privately and never added to page images, public wire results or diagnostics.
The normal capture scheduler and existing operation budget delimit the
measurement; there is no additional timing wait, focus-method patch, page-global
controller, permission, input driver, public wire schema or module boundary
change. The existing synchronous popup and upload activation mechanisms remain
unchanged.

Capture validates the pictured hit separately from its editing host. Editing
inheritance follows DOM parents and stops at noneditable boundaries; no nearby
fields are guessed. Single writes also accept a native text field's explicit
HTML label, including noninteractive descendants, through
`HTMLLabelElement.control`. An intervening independently actionable control
blocks label resolution. The associated input must already be visibly captured;
its original identity, fingerprint, clipped geometry and current label
association validate before focus, after selection and before insertion. Its
clipped bounds must also avoid every captured unavailable region, so a separate
label cannot bypass an unavailable input's own bounds. Current paint-source
traversal must still reach the input, preserving ancestor opacity and
content-visibility eligibility even for a separate external label.
`write_fields` retains direct-native field eligibility so a later field cannot
rebind through a changed label after an earlier write. Click caret behavior is
unchanged. The source binds the hit, editor, root and contents to the current
capture, focuses the editor, checks the active-element chain through its shadow
roots and selects only that editor's contents. Ancestor frame documents,
geometry and focus are revalidated afterward. Native fields use select();
contenteditable uses a DOM Range verified through composed selection ranges.
Email retains its native select-all handling without offsets. Point layers, hit
identity, editability and unchanged contents validate again after focus and
selection. The actual write verifies that the same editor still owns the full
selection immediately before dispatch. A contenteditable selection is full while
its single composed range starts at the editor's first position and ends at its
last, with no node of the editor before or after it. An editor that manages its
own selection can therefore restate the boundaries inside its descendants
between selection and dispatch, and a restated range that leaves out an edge
node such as a rule, an image or a placeholder is refused. A boundary may sit
only in ordinary editable content: every element between it and the editor must
be an HTML element without its own `contenteditable` attribute and without a
shadow tree. That refuses a nested editing host, a noneditable island, a shadow
host and SVG or MathML content. The range may end directly before the padding an
editor leaves at the end of a line: images with no source, no alternative text
and no area, then a line break that is its parent's last child and so begins no
other line. The caret before that padding is the last position in that parent,
which also admits the caret of an empty editor. Loss of focus and a changed
selection are reported as separate errors. Empty replacement uses native
deletion; it needs a selection, because deletion at a caret acts on the
structure around it, so a bare caret is refused unless the editor holds no
nodes.

In a hidden document without browser focus, Chrome can move activeElement
without sending focus events. Capture observes synchronous clicks on native text
and number fields, write activation and insertion, and key input. When focus
actually changes it supplies missing blur and focusout on the departing field
and focus and focusin only on the targeted field. Press-driven transitions
precede pointer release. Only events observed at the field can suppress
duplicates. Focus redirected to a different field does not authorize a new entry
event there, even on a later action that finds it already focused. For both
foreground and background keys, a field must take focus before keydown. If the
handler transfers focus, Capture skips keypress and the default action. Events
are untrusted. This neither changes document focus nor forces a commit. A field
that reformats on activation needs a separate click and a fresh view before
writing. Earlier bindings remain immutable. A successful dispatch alone says
nothing about a later validation, delayed change, restored tab or saved
application state.

Nonempty replacement never touches the system clipboard. The text is an argument
of the `write` command, which `chrome.scripting` delivers only to the bound
document's isolated world. There the source dispatches one `paste` event whose
`clipboardData` is a `DataTransfer` it built, holding the text as `text/plain`.
The event is dispatched at the editing host. A real paste targets the element
holding the caret, which can be an element inside the host, so a paste listener
attached below the host does not run and the text is inserted natively. An
editor that handles paste reads the text from the event and cancels it, as it
does for a real paste. Chrome runs no default action for an untrusted paste, so
when the event is not cancelled the source performs it: after rechecking that
the editor still holds focus and the full selection, `execCommand('insertText')`
inserts the text natively. This is the same shape as key input, which dispatches
untrusted key events and performs the defaults it can reproduce. A listener that
moved focus or selection without cancelling stops the write with nothing
inserted. A cancelled paste confirms that the editor took the event, not that
the application accepted the text. Chrome replaces an unpaired surrogate in an
injected argument with U+FFFD, so each Capture write entry refuses such text
before any input and before it takes the view, and a batch before its first
field. The refusal is not in the wire schema, where an extension that received
such text from an older Worker would close its connection instead of failing one
request. No debugger, CDP, value assignment or other input implementation is
used, and the extension holds no clipboard permission.

Native insertion differs from a browser paste in three ways, measured in
headless Chromium 153. It reports `insertText` input events, one per line,
instead of one `insertFromPaste`, and no `beforeinput`. In a contenteditable
editor it types the text: a line break becomes the editor's own paragraph break,
and runs of spaces collapse where the editor's white-space collapses. Chrome
also performs it as one editing command per line over the whole field, so its
time grows with the square of the line count (in a textarea, about 0.5 s for
1,000 lines, 2 s for 2,000 and 8 s for 4,000, against under 50 ms for a paste).
A native insertion therefore takes at most 1,000 line breaks, counting a
carriage return as Chrome does; a longer text stops the write after the
uncancelled paste event, with nothing inserted. The limit does not apply to an
editor that handles paste. Native text fields and textareas otherwise receive
the same value a paste gives them, including Chrome's own newline, length and
numeric filtering.

Capture/input operations are exclusive per tab (`dom-capture/tab-lock.ts`);
overlapping agent operations return `tab-busy` before dispatch without consuming
the busy tab's view. A background monitor capture waits for the tab within its
own 15-second envelope instead of failing. An agent operation waits up to five
seconds for a monitor capture in progress, keeping its run inside Bridge's
deadline, then returns `tab-busy` before dispatch. Different tabs can measure
and act concurrently. Chrome's single offscreen document is queued for
rendering, with at most eight reservations. A render waits for the document, and
for it to open, until its operation's deadline. A document that does not open in
time fails the operation as shared infrastructure, not as that page's image.
Once the document is open the render holds it for at most five seconds
(`renderMaxMs`) and never past that deadline: the service worker races the
renderer's answer against that limit and closes the document when it passes.
Only the document whose image overran is reported, as a failed capture when it
is the top document and as an unavailable region when it is a child frame. A
child document that exhausts its own hold is remembered in service-worker memory
by tab and Chrome document ID (at most 64 entries) for 120 seconds and retried
with a one-second hold limit (`slowFrameRenderMaxMs`) so a transient stall
recovers on the next capture if it then renders within that one-second limit; a
second overrun skips capturing that child document into its unavailable region
for a 60-second cooldown, after which it is retried with that one-second limit
again (retaining the record for 120 seconds past the cooldown). A successful
render clears the record, navigating or reloading the frame mints a new document
ID, and a service-worker restart clears the in-memory table back to the
five-second hold. A child document whose normal render takes between one and
five seconds stays degraded after an overrun while captures keep triggering the
one-second retry, until the record expires, the frame navigates or reloads, or
the service worker restarts. The next queued render opens a new document. The
bound is per image: each image queued ahead of a render delays it by at most
that hold. When that image failed, overran or was its document's 64th, add the
time to close the document (milliseconds, unless Chrome does not answer the
close; see below) and to open the next (about 80 ms). A capture of several
documents can wait once before each of its images, and enough overrunning images
ahead of it can still exhaust its 15 seconds.

The offscreen document stays open between renders, because opening one starts a
renderer process (about 80 ms, against about 15 ms for an ordinary image in an
open one). It is closed after a render that failed or overran, which may have
left work running in it; once no render has used it for ten seconds; and after
64 renders, because its renderer's memory grows with each image. Whether one is
open is read from Chrome before each use, so a document closed elsewhere is
opened again. The idle timer lives in the service worker: if the worker stops
first the document stays open, and the next worker closes whatever document is
open before its first render. If Chrome refuses a creation, or refuses a close
while a document is open, further offscreen work is explicitly unavailable for
the rest of that service worker's lifetime; the error asks for an extension
restart. A close Chrome has not answered leaves the document's state unknown.
The operation that asked stops waiting after two seconds and fails, except that
a successful image is still returned when only replacing its document is
pending. Later operations neither open nor use a document until Chrome answers
or their own deadlines pass. Operations release their other temporary resources.
A failed operation can follow applied input. Click checks the bound target and
local layers before each pointer/mouse event. Changes stop the remaining events
without redirecting to another element or a common ancestor. Write capability
checks before focus report no input on failure. Other failures after focus or
selection begins can leave input uncertain and must not be replayed. The
prepared binding is released with its owning capture.

Number fields support native select(), but Chrome hides their offsets. Capture
records their selected text and composed range projected around the exact input,
including through outer shadow roots. Before dispatch it requires the same
range/text, numeric type, value, bad-input state and focus. A capture-owned
input listener invalidates intervening numeric edits, including edits whose
invalid visible text leaves value empty. Capture release, replacement of the
prepared field and write completion remove that listener. Chrome also hides
invalid numeric text from Selection.toString(), so retained-selection checks
cannot distinguish every invalid-text caret change. Numeric dispatch
synchronously calls select() again and revalidates the original binding and
selection before insertion or deletion, without an intervening await. Clearing
must leave both an empty value and no bad-input text. No numeric parsing, value
assignment or fabricated input events are introduced; browser constraints and
application acceptance remain observable postconditions. Local activation on the
deployed `a0c748c` baseline plus this numeric owner verified real
write/write_fields in background Chrome 157, including native events, clearing,
shadow roots, preflight rejection and stopping after target movement. Production
activation at merged revision `6c30f286` independently renewed these native
numeric claims on extension 0.75.0 and MCP 0.112.0.. Source/build checks alone
do not establish runtime acceptance on another revision or application.

Numeric writing ships in extension 0.75.0 with MCP 0.112.0's updated tool
descriptions. Its input wire schema, permissions, dependencies and capture
boundaries are unchanged. Use the current tracked-context transport from main;
the withdrawn untracked-context handshake is not part of this release. Deploy
the Worker, activate the matching extension and refresh the host catalog before
post-release acceptance.

Native-control classification has one home, `isTextControl` in the serialized
`inspectDocument` body in page.ts. Numeric preparation, selection invariants and
listener cleanup stay beside that body's write functions; they must not move
into Bridge or MCP. They depend on the live DOM and owning capture, not
authentication or transport. The existing type-only/no-dynamic-import lint rules
and Capture dependency rules enforce this boundary. Tests keep their VM adapter
private in tests/dom-capture/write.test.ts and compile the actual nested
functions once per test module; no runtime exports or generic test framework are
introduced. Extracting by nested function name remains an explicit maintenance
coupling, checked by the fixture and behavior assertions.

Images are the browser's own rendering of a script-free snapshot of each
document. Measurement, views, captured layers, frame ownership and input guards
do not depend on the snapshot: actions hit-test the live page at the point and
compare it with the layers captured at measurement. Nothing from a snapshot is
ever loaded as a document or consulted for input. Measurement reports frame
owners, unavailable regions and the caret in source order; every guard tests
their rectangles, so no stacking order is computed.

A `<form>` exposes its listed controls and images as properties named by their
`name` and `id`, and an `HTMLDocument` exposes named elements (`document.body`,
`document.querySelectorAll`) via `[LegacyOverrideBuiltIns]`; both replace
built-in members on the instance: with `<input name="matches">` inside,
`form.matches` is that input, and with `<img name="body">`, `document.body` is.
Any element or document Capture measures, pictures, reads or acts on goes
through their interface prototypes across `extension/dom-capture/**/*.ts`
(excluding `element-members.ts`, `offscreen.ts` and `renderer.ts`).
`dom-capture/element-members.ts` owns the shared readers used by bundled modules
(the snapshot, rasterizer, fields, video and live-overlay helpers). A serialized
function can import only types, so `inspectDocument`, `text.ts`, `scheduler.ts`,
`popup.ts` and `upload.ts` read through prototypes directly or nest readers of
the same names. The `capture/page-element-members` lint rule in
`eslint.config.mjs` reports a direct member read, or a destructuring
declaration, on a value whose type is or includes a DOM interface a form or
document satisfies; it does not see intersection or mixin types or an element
passed to a helper typed structurally.

Right after each document's measurement, Capture injects
`dom-capture/snapshot.js` into that document's ISOLATED world and calls
`ventriloSnapshot`, which requires the measurement it follows to be the
document's current capture. The snapshot reads that capture only through
`MeasuredDocument` in `messages.ts` (its ID and release state, captured element
nodes, pictured frame owners and excluded roots), as an own window property: a
named page element cannot stand in for it, the bundle's entry points or its
state. It serializes the composed DOM, flattening shadow roots and slots with
computed styles, and inlines every resource it keeps as a data: URL. A flattened
tree's sheets are dropped, so each element written with its computed style
(flattened shadow content, hosts, slotted elements, renamed elements) whose
`::before` or `::after` generates a box carries a snapshot marker, and a rule at
the end of the body gives that pseudo-element its live computed style, keeping
its content, counters and quotes; its url()s follow the resource rules. Rules a
flattened tree's sheets give its other pseudo-elements (`::first-letter`,
`::first-line`, `::placeholder`, `::marker`) are not kept. It removes scripts,
event handlers, base/meta refresh, `<source>`/`<track>` children of media
elements and other active content. A page attribute spelled like one of the
snapshot's own markers is kept: those are named at random for each snapshot
(below), which the page can neither forge nor select. Each element whose source
is a captured node carries its element ID. Live facts an SVG image cannot know
travel as the snapshot's `root` (layout viewport, inner size, RTL offset, root
font size, canvas color, live answers to hover/pointer/scripting/color media
features, quirks mode). Placement compensations keep the image's layout equal to
the live one: a scrolled root is shifted by `position: relative`. An element
scroller uses native `scroll-initial-target` and centered scroll snapping when
an unused pseudo-element supplies a layout-preserving target. The one-pixel
invisible marker is absolutely positioned inside an existing containing block,
or floats with a zero margin box at the content origin of ordinary block flow.
The marker adds no child node. Its numeric geometry travels in a snapshot
attribute, is validated by the rasterizer, and joins the existing head override
sheet. Native scrolling preserves the source containing blocks, clipping, paint
order and sticky layout. Other scrollers retain the existing scroll
compensation, selected before serialization. Native text controls,
fieldset/button anonymous layout, static flex/grid/multicolumn layout, and
occupied pseudo-elements, block alignment with a shifted float origin, clearance
affected by the float, and a new containing block introduced by parent emulation
can require that compensation. Scrollbar gutters replaced with padding also
retain compensation because they change the native snapport. Snapshot rules
disable competing authored initial targets and snap settings. Native snap
declarations join the marker stylesheet without rewriting inline styles.
Conflicting inline-important snap settings or initial targets retain emulation,
preserving exact `[style]` selectors. Compatibility checks the declarations
actually emitted: authored important values on an authored-style element
(including captured canvases), and pinned declarations on a computed-style
element. Inherited or variable important values can change under the snapshot
cascade; compatible literal resets and zero lengths are preserved. Resource URL
rewriting in a retained authored inline style also requires emulation when the
bytes change; the writer's shared short-data-URL rule preserves already
canonical inline references. Forwarding slots whose boxes the writer's flattened
assignment omits retain compensation, while emitted slots remain eligible. One
serializer-owned plan selects children, slot routing and authored/computed style
sources for each measurement pass. When sticky measurement writes styles,
synchronous page callbacks can change the tree, so the writer gets a fresh plan
from the same planner after measurement. Each marker pass uses its plan's
emitted ownership and style decisions while scanning live descendants for
conflicts. Terminal writers do not plan omitted children, and renamed elements
emit their computed declarations once. Metadata omission is shared by planning,
writing and conflict scans. A body whose serialized overflow becomes visible
also retains emulation. Eligibility also accounts for animation declarations
that the writer will pin and for top-layer or emulated placement that rewrites
the scroller itself. Per-measurement marker decisions share the captured
animation facts, are cached for the walk, and are then discarded. Per-pass
subtree conflict caches keep nested scrollers from repeatedly scanning the same
descendants; clearance and inline-target answers stay separate, with root-only
rules outside them. A known conflict stops pending sibling scans. The writer
clears these caches and the document walk clears its plan before asynchronous
resource processing, including error paths. Sticky ownership follows the flat
tree past boxes to which overflow does not apply, including non-atomic inlines
and internal table rows/groups.

Every name that exists only in the image holds a token drawn at random for each
snapshot (`snapshotNames` in `messages.ts`): the marker attributes for frames,
captured nodes, undefined elements, focus and form states, generated content,
scroll targets and remembered sizes; the elements the snapshot adds (slot
wrappers, backdrops, masked-field boxes, renamed elements); and the rasterizer's
root attribute and cascade layer. The image keeps the page's style sheets, and a
page cannot know the token, so its rules cannot name any of these and its markup
cannot carry them. That closes the attributes and the layer, which a selector
reaches only by name. An added or renamed element is still an element: a rule
that does not name it (`#host > *`, `:not(p)`) reaches it, one of the limits
listed with the rasterizer below. The snapshot returns the token with its markup
and the rasterizer derives the same names from it.

For an emulated scroller, each box laid out in it (its flat-tree child past
`display: contents` ancestors and default slots, including frames, canvases and
renamed elements) moves by `position: relative`. Absolutely or fixed positioned
elements whose containing block is that scroller move through their insets. An
axis placed against an anchor follows the anchor. This existing compensation can
still change the containing block and paint order of static wrappers, so those
layouts retain that limit when a native target is unavailable. Scrollers with
conflicting authored important initial targets also retain emulation; those
targets can still cause additional native scrolling in the image, a pre-existing
limit confirmed for a captured canvas. Compatible native scrollers contribute no
emulated offset, and their sticky descendants keep native positioning.
Root-scrolled fixed elements retain their used offsets. A scroll container's
scrollbar gutter becomes padding because the image draws no scrollbars; animated
values are pinned inline at what the synchronous walk reads, without pausing the
live animations; `:defined` state is marked; undefined custom elements keep
their live look. An image has no focus, so the live focused element (inside
shadow roots) and its shadow-including ancestors carry snapshot markers for the
`:focus`, `:focus-within` and `:focus-visible` they match live; flattened
content's computed styles already reflect focus. Every frame owner becomes an
empty element with its live computed style, which the rasterizer turns into an
image box (an SVG image creates no embedded documents, and a frame owner without
one would take no space); pictured ones also carry the owner's captured element
ID and live content box, and show the frame's own image.

The image's new elements have no remembered sizes for deferred content. During
the snapshot walk, Capture reads unconstrained content-sized axes whose
`contain-intrinsic-size` can remember a size. Snapshot attributes carry the used
content box lengths to the existing raster override sheet. Chrome still chooses
which descendants to lay out, and the authored style attribute retains its
cascade priority. The immediate layout parent must use ordinary block flow or
allow the main axis of a non-flexing item. Outer flex and grid app shells can
still contain these sections. Border-box elements with scrollbar gutters keep
their authored size because placement already recreates the gutter as padding.

The walk changes nothing it does not restore within the same task. Two
measurements touch the live DOM: each sticky element in an emulated scroller is
set to `position: static` inline to measure its offset, then its style attribute
is restored exactly (removed again when it had none); and a hidden probe element
is appended to the root and removed to learn whether the root's font size is the
initial `medium`, which depends on the root's family and user settings that no
style read reports. Both are accepted transient mutations: they do not survive
the task or reach paint, but the page's mutation observers can see them. A page
rule can match either changed state and name an image, so the page's world
resolves style after each change and after each restore (see the page-world
loads above).

Video frames in the viewport are captured by `snapshot/media.ts`. Same-origin,
blob and CORS-enabled players retain direct canvas readback. A cross-origin
HTTP(S) player loaded without CORS uses a detached, muted, CORS-enabled video
with the same `currentSrc` and observed `currentTime`. The source server must
permit that read. The detached player never enters the document or plays. After
loading and seeking, the source URL and dimensions must still match the live
player before and after encoding. Successful decoders use `preload="metadata"`
and remain paused for reuse; each capture seeks to the newly observed time and
encodes a fresh frame. The document retains at most 48 decoders, with a
two-minute idle expiry. Source changes, departing the viewport, decode failure,
pagehide and bundle retirement release them. Concurrent reads cannot share a
busy decoder. At most 12 media readers run together, using half the remaining
snapshot time so images, fonts and sheets retain time to load. Direct readbacks
enter the queue before cross-origin decoders so stalled sources cannot block
available pixels. Failure stays local to the video and is rendered as “Video
frame unavailable” with the existing missing resource diagnostic. There is no
provider-specific URL rewriting, thumbnail lookup, credential transfer or new
execution boundary.

In a tab that was never shown (as `open_link` opens tabs), Chrome for Testing
153, 155, 157, 158 and 160 held file and script-fed video loads until the tab
was shown: the player stayed at `HAVE_NOTHING` with `NETWORK_LOADING`, and a
detached decoder in that document was held too. It stopped holding them once the
frame had played any media, which Capture arranges for tabs a task opens (Tab
lifecycle, above). The release stayed with the tab's top frame through later
navigations, another site's included, where even players in the new page's
initial HTML loaded; a child frame from another site stayed held until it played
media itself, and another tab was unaffected. A script-fed player that loaded
there had decoded a frame to read. A file-source player that loaded had not: it
reported no decoded frame and drew no pixels until the tab was shown or the
player was seeked, while a detached video that loads the same file and seeks
did. A shown tab usually draws a frame in all these cases; the hidden one paints
nothing.

In a hidden document, a video in view whose player has decoded no frame
(`getVideoPlaybackQuality().totalVideoFrames` is zero, which holds per loaded
source and counts a fully transparent frame) is therefore read through the
detached decoder at the player's current time when its source is an HTTP(S) URL
and either the player holds data or the document has played media (so the
decoder is not held). The source must be readable anonymously (same-origin or
CORS), and a live player without metadata has no size to compare with the
decoder's. These reads queue behind the direct ones, like the cross-origin
decoders. A poster is the page's own stand-in and is drawn as before; an empty
`poster` attribute is no poster.

A hidden video left without a frame and without a poster is reported by what its
player holds. One holding data has a frame that went unread (a script-fed source
with nothing decoded, a refused read, a passed deadline) and is drawn as “Video
frame unavailable”, as any unreadable frame is. One without data is marked
“Video not loaded” and reported `video-not-loaded`: a file or script-fed source
still loading, or a natively lazy video. That mark is an outline and a small
label chip, see-through elsewhere, because the live element paints nothing: a
still or backdrop the page paints behind the video stays visible. `networkState`
decides, not `preload`: a video that is not loading is neither decoded nor
marked. The one exception is a natively lazy video (`loading="lazy"`): Chrome
starts its load when it nears the viewport, which a hidden document never works
out, so it sits idle with no source selected. It is marked unless it would fetch
nothing once shown (`preload="none"` without `autoplay`); its frame is not
decoded. A MediaStream is not held and, without a frame, is as empty when shown.

These rules read every hidden document, in a tab a task opened or not; only the
muting and the stream are limited to task tabs. A visible document's videos are
read as before, without the decoded-frame check. The mark does not establish
that the shown tab would draw a frame: a source that will fail, an audio-only
source and a script-fed player that waits for a gesture get it too. A video
whose box the page clips or covers (YouTube's watch page keeps its player under
a thumbnail) is still read or listed, and its frame or mark is not seen. The
decoded frame is the one at the player's current time, zero for a player that
has not started.

Resources follow the viewport on both axes: `<img>` sources, video posters,
image buttons and laid-out SVG `<image>` outside it are not fetched (an SVG
`<image>` or external SVG `href`/`xlink:href` inside a `pattern`, `symbol`,
`mask`, `clipPath`, `marker`, `filter` or `defs` has an empty box of its own and
paints only where referenced, so it is fetched only when reachable by `#id`
reference from a rendered element in the same tree; `<defs>` itself is not a
renderable target), nor is an `<img>` the live page did not decode (lazy,
failed, blocked or still loading). Such an image usually shows nothing live, but
not always: Chrome can keep painting the previous image after a `src` change. It
is drawn empty, and one in the viewport is reported missing (`fetch-failed`,
visible). CSS backgrounds are fetched only for elements in view. A same-size
placeholder keeps layout. The serializer does not scroll to reveal lazy content.

A document's Content Security Policy does not bind the snapshot's reads: Chrome
checks a request made from an extension's isolated world, or by its service
worker, against the extension's policy, not the page's. And a style names more
than the page loads: every candidate of an `image-set()`, every source of a font
face, the background of a pseudo-element that generates no box. The snapshot
therefore reads no URL the document's policy is known to have refused, and where
a style offers alternatives it takes the ones the page requested.
`load-recorder.ts`, a second document-start content script, runs in every
document's ISOLATED world and keeps both facts per document
(`document-loads.ts`). A listener for trusted, enforced
`securitypolicyviolation` events keeps each refused URL, under every directive
but `connect-src`; Chrome reports the URL before any redirect, including for a
load refused at a redirect hop. It sits on the window's capture phase before any
page script runs, ahead of every listener a page can add, and ignores events a
page dispatches. A report-only policy refuses nothing. A `PerformanceObserver`
for buffered `resource` entries keeps the URL of every request Chrome lists for
the document, whether it loaded, failed or was refused, including those before
the recorder, those served from a cache and those past the page's 250-entry
timing buffer; requests scripts make (`fetch`, `xmlhttprequest`, `beacon`) are
left out, and the snapshot's own page-side reads are among them. URLs are kept
without fragment or credentials. The record lives in the isolated world, which
an extension update keeps. It holds 8,192 requested URLs within 1,000,000
characters; later ones are not kept. Once a request finds the record full, a
URL's absence from it says nothing, and the choices below that rest on absence
are made as for a document with no record.

Refusals are kept as a Bloom filter, not as a list: a block of 2,097,152 bits
(256 KB), allocated at a document's first refusal, in which each refused URL
sets seven bits. A bit is never cleared, so a refused URL answers as refused
however many refusals follow: there is no bound to reach and nothing a page can
do to make the record forget one. Which bits a URL sets depends on two numbers
drawn at random for each record, so markup cannot name URLs that set the bits of
one it wants reported missing. Markup injected into a page can have thousands of
loads refused on purpose; with 6,000 refused background layers ahead of it, a
rule naming how a field's value starts was fetched by a build that kept a
bounded list and dropped what did not fit. The filter errs the other way only: a
URL never refused answers as refused when other refusals have set all seven of
its bits, and the snapshot reports that resource missing. Measured with URLs of
four shapes, that is none in 200,000 after 25,000 refusals, 0.01% after 100,000
and 0.65% to 0.68% after 200,000, as the arithmetic predicts (0.65%); past
200,000 it climbs (12% at 400,000, 78% at 1,000,000) until every URL of the
document answers as refused. A font source wrongly answered as refused still
takes the missing path and is not dropped for the device's font: see the font
rule below. An `image-set()` whose chosen candidate is wrongly answered as
refused keeps another candidate the page requested, if it requested one, and
reports nothing. A refusal is keyed without its query: a policy matches a URL by
scheme, host, port and path, never by query, so what it refuses under one query
it refuses under any, and addresses that differ only there (a beacon's) are one
refusal. A refusal at a redirect hop is reported by the address first requested
and so covers that address under any query too, as does a refusal under another
directive (a script refused at a path whose other queries serve an image the
policy allows). The filter cannot list what was refused, only answer for one
URL; nothing lists it. On the eval's 24 live sites, 3 of 253 documents had a
refusal and so a block, with 42 refusals at most.

`fetchResource` answers a refused HTTP(S) URL as unreadable before its cache,
the page's fetch and the service worker's, so it takes the ordinary missing
path. Chrome delivers each refusal from a task it queues when it refuses the
load, so one that the snapshot's own page-world reads cause is not in the record
within that task: after its walk, and before any resource is read, the snapshot
waits for one posted task (on a page whose refused background changed address
every millisecond, 12 of 12 foreground captures had otherwise read it). That the
posted task runs after Chrome's is measured on 155 and 158, in shown and hidden
tabs, not promised by a standard: the two are on different task queues. A listed
request chooses among alternatives, and its absence withholds nothing: Chrome
lists no request made for a style sheet it loaded from another origin without
CORS, so most pages' fonts and backgrounds have no entry (an earlier build that
read only listed URLs lost them on three of thirteen live sites). An
`image-set()` is cut to the candidate the page loads; an image is laid out at
one pixel per CSS pixel and would otherwise choose a candidate the page did not
load, as it did on a denser screen. That candidate is the one Chrome chooses for
the device's pixel ratio: of the candidates whose `type()` it loads, in order of
resolution, the first at or above the ratio, or else the highest (measured at
ratios 1 to 3; it does not load `image/svg+xml` there). The choice needs no
entry, so it holds for a computed value, a fetched sheet, a choice still loading
and one that never answers. When the page requested other candidates and not
that one, its requests say what it chose and those are kept; a set whose choice
can be told neither way (a `calc()` resolution, with nothing requested) has each
URL emptied. A loaded font face keeps the `local()` sources before its first
usable source and then the first usable source the page requested; when it
requested none, the first usable source that answers as refused, kept so that it
takes the missing path (logged for the operator, as any face the snapshot could
not load) where it would otherwise be dropped for the device's font, a requested
source being able to answer as refused; when neither, the `local()` sources
alone if there are any, else the first usable source as before. A font source
that needs no request (`data:`, `blob:`) is never listed and counts as loaded;
an `image-set()` candidate that needs none is kept when it is the one Chrome
chooses, whatever was requested for the others (another rule or element can have
requested them), and is no sign that the page chose otherwise. A sheet whose
text had to be fetched keeps its first usable sources, nothing being listed for
it, and so does every sheet of a document whose record is absent or full. Text
that spells `image-set(` inside a CSS string or comment is left as written. A
`::before` or `::after` that generates no box contributes no URL. An attribute
is read only where the page loads it: `src` on an image button, and `background`
when an element in view paints with it.

Chrome checks a load against the policy of the JavaScript world that starts it,
not only for Capture's own fetches: a style that an isolated-world read is first
to resolve loads its images outside the page's policy, and reports no refusal
(in a never-shown tab, which does no rendering, or for a style changed since the
last frame), and so does an image whose source the isolated world sets. Fonts
were not separated by measurement: Chrome had already tried a late face under
the page's policy before the style that asks for it applied. So the page's own
world starts those loads (`page-loads.ts`). `bootstrap.ts` installs four
listeners in the MAIN world at document_start, before any page script, holding
the native methods they call, using no iterator a page could replace, and
sitting on the window's capture phase, ahead of every page listener. Capture's
isolated world dispatches their events synchronously, through the dispatch
method's prototype (an element with `id="dispatchEvent"` takes that name on the
window), and each listener stops its event first, so no page listener runs
during the dispatch, to change the page between it and Capture's reads or to
learn of them. Two resolve the document's style and layout, and with them
pending styles, in the page's world: one queues the native read as a microtask,
which runs with no script on the stack and directly ahead of the continuation
the dispatching code queues with its one await (an async wrapper around that
await would add a step, in which a page microtask queued by an earlier one ran
first and changed a style: the image then loaded unrefused); one reads before
the dispatch returns. Both read the window's scroll position, which resolves the
document's style and layout and needs no element; the queued read is bound when
the listeners are installed, because binding reads the function's own name and
length, where a page could later put accessors that learn of each read or stop
it. One moves a detached element's inert source attributes
(`data-ventrilo-probe-*`, an allowlist of what chooses a source and how it is
requested, `srcset` and `src` last) onto their real names; one focuses an
element without scrolling.

Which of the two reads is used decides whether a refusal is recorded. From
Chrome 157, `ContentSecurityPolicy::ReportViolation` sends no
`securitypolicyviolation` event, report or DevTools issue when the innermost
script frame at the refusal belongs to an extension's file and the document is
not the extension's, in either world (Chromium `2208c7c`; the check was written
in 2015 and had no effect through 156). The load is refused all the same. The
synchronous read and focus run under such a frame, the listener's own, so on 157
and 158 they resolved a refused background that was then neither requested nor
reported, and the snapshot went on to read it. A read with no script running is
reported in every version (measured on 155, 157 and 158; a call made through a
built-in such as `forEach` is not, and a read the isolated world queues loads
the image unrefused). So Capture uses the queued read wherever it can wait, and
the synchronous one only where a wait would change what the page sees: between
the events of one synthetic input, where a wait would run the page's microtasks
and a synchronous dispatch runs none, and around the walk's own passing changes.
Chrome restyles inside `focus()` for whichever world called it, after the focus
has moved: called from the isolated world, a rule matching the focused field
loaded its image unrefused, and with an attribute selector told its address how
the field's value starts. So where Capture itself calls `focus()` (a click into
an editable field, a write, a key, find's focus restore) the page's world
focuses, and cancels the event to say it did; a document without the listeners
is focused from the isolated world, as before. The element reaches the page's
world as the event's related target, which Chrome 155 to 158 does not retarget
for an event dispatched on a window, also from inside closed and nested shadow
trees. The options the native is given have no prototype, where a page could put
accessors that an ordinary object inherits. The page's world returns nothing
else; the isolated world reads the outcome from the DOM and the refusal record.
The queued read runs when each `inspectDocument` command starts, before its
first read (in a frame, the viewport's size is read from the parent document's
layout too), when text extraction starts, after a find's reveal, at the
snapshot's start, after each of its waits, before each lazy image probe and
before the walk. Capture's page-world scheduler, which in a hidden document runs
the page's frame, resize and intersection callbacks and reads layout between
them, is an extension file too: it queues the same read before each of its
stages and before it measures the images it waits for, and reads every animation
of the document before it finishes any, since reading the next would resolve
what finishing the last changed (without it, backgrounds those callbacks set
were refused unreported on 158 and then read by the snapshot). The synchronous
read runs after each focus, before each read Capture makes between the events of
one input (a click's target checks and caret placement, a key's checks after
`keydown`, a write's native insertion after a paste event the page did not
handle, an upload's checks after activation, after the file is set and after
`input`) and after each transient change the walk makes to the page (sticky
measurement, the root font-size probe). What the last event of an input changed
is left for the next command's queued read. Each forces a layout, which the
reads after most of them would force anyway; the capture-paths eval's capture
times and scores were unchanged (`evals/capture-paths/README.md`). A page that
dispatches these events itself can only start its own elements or resolve its
own layout. A probe copy holding no source attribute has nothing to start, and
an image with no source anywhere is not probed. The cross-origin video decoder
(below) is still started in the isolated world, for the URL the page's own
player has loaded.

Known gaps, each read as before: a document that started before the recorder and
the page-world listeners (open when the extension was installed, or first
updated to this build) has no record, resolves style in the isolated world and
gets no lazy image probes, so those images stay empty and are reported missing
by their source or first `srcset` candidate; `document.open()` removes every
listener of the window, so a rewritten document, or a frame filled with
`document.write`, records no refusal and starts nothing in the page's world
afterwards; the sources of a font face named by a sheet loaded from another
origin without CORS are chosen as before; page code that changes a style while
one of Capture's own reads waits inside the media readers (a video seek, a
canvas read), before that reader's next layout read; on Chrome 157 and later, a
refusal that the synchronous read or focus causes inside one input (a rule that
comes to match through a handler of an earlier event of the same click or key,
or through the focus that input places), which is refused but not recorded, so
the snapshot that follows reads that URL itself, as the `click-policy` case
shows in a foreground tab; focus that Chrome itself moves inside a call from the
isolated world, which restyles there as `focus()` does: a synthetic click on a
label, whose activation focuses its control, and `window.find` reaching text in
a field each loaded a `:focus` rule's image unrefused on 153 to 158 (`blur()`
was not measured); the editing commands a write and a key's default action run
(`insertText`, `delete`, `forwardDelete`, `insertParagraph`), which Capture
calls from the extension's world and inside which Chrome restyles the changed
field, so a rule on its state (`:placeholder-shown`, validity) loads its image
unrefused, while one on an attribute a page handler sets from the typed text is
refused as usual; and a display-locked subtree (`content-visibility: auto` or
`hidden`, `hidden="until-found"`) that a document-wide layout skips and an
isolated read then styles, not measured. Verified with local fixtures and live
sites on Chrome for Testing 153, and on 155, 157 and 158 (2026-11-20 and
2026-11-21).

The one undecoded image that is fetched is a hidden document's native lazy image
in view. A tab opened in the background and never shown (as `open_link` opens
tabs) does no rendering, so Chrome never loads a `loading="lazy"` image there,
even one in view. In a hidden document (`document.hidden`), each lazy `<img>` in
view with a drawn box that is not complete is drawn from the source Chrome would
choose; one that failed live is complete and keeps the rule above, as does every
image of a visible document. Before the walk (`lazyImageSources` in
`snapshot/media.ts`), a detached probe made with `document.createElement`, never
a clone, so no inline handler runs, copies only the image's `src`, `srcset`,
`sizes` (a leading `auto` becomes its live content-box width, which a detached
image cannot know), `crossorigin` and `referrerpolicy`, and loads eagerly. When
its parent is a `<picture>`, the probe sits in a detached `<picture>` with fresh
`<source>`s copying only the `srcset`, `sizes`, `media`, `type`, `width` and
`height` of the sources before it. The copies are held under inert names, and
the page's own world starts each source and then the probe (above), so the
document's policy binds the probe's request as it binds the page's; a document
whose page world does not start them gets no probes. Chrome checks a hidden
document's own lazy image against the policy when it chooses the source, so one
refused live is complete and never probed; the probe matters where its choice
differs, as with `sizes="auto"`, which it resolves to the laid-out width. Chrome
157 reports a probe's `currentSrc` only once the chosen source has image data or
failed (it is still empty after microtasks, a task and 100 ms), so probes are
read on their load event, waiting at most half of what remains of the snapshot's
deadline while canvases and video frames are read (a hidden tab delays the
bounding timer to whole seconds), then stopped. A probe that failed (refused by
the policy, blocked by CORS, CORP or the server) leaves the image empty and
reported missing by the source Chrome chose, as one that failed live: that
source is never read through the extension's fetch, which page rules would not
have allowed. A probe that has not loaded in time names no source, and the image
stays empty and reported as above. At the walk a probed source is used only
while the image is still undecoded and its source attributes (and its
`<picture>` sources) are those the probe copied; a page that loaded or replaced
the image since is drawn as it is now. The source goes through the ordinary
resource path (page fetch, worker fallback, limits, "Image not loaded" when it
fails), with the probe's natural size, and the live box stays pinned. The
probe's request is the one network load, the same one the page makes once shown;
the resource read usually comes from the HTTP cache, and its byte limits decide
what is inlined. Probes are bounded like the resource reads: at most 48 images
per document (`MAX_LAZY_IMAGE_PROBES`), 12 loading at a time
(`RESOURCE_WORKERS`), none started after the wait ends; further images stay
empty. Nothing in the live page changes: its image stays unloaded. Script-driven
lazy loading (a `data-src` swap when the image intersects) needs rendering the
hidden tab does not do, and stays empty. Verified on Chrome 157 in never-shown
headless tabs: a fixture's plain, `<picture>` and `sizes="auto"` lazy images
drew the source the shown tab then loaded (not a `media` or `type` source that
does not apply), its inline `onload` did not run, and differing pixels against
the shown tab fell from 10.6% to 0.13% on css-tricks.com (23 lazy images in
view) and from 0.8% to 0% on vox.com (2).

A snapshot has its own deadline, the earlier of the operation's and at most 6
seconds or half of what remains of it, so child frames and rendering keep the
rest. Each resource is read through the page's own fetch first (`force-cache`,
same-origin credentials), its body read as a stream and cancelled at the size
limit. After one second, or when CORS refuses it, `resources.ts` in the service
worker may fetch it instead: only for a capture in progress, only from the
granted document (Chrome's sender tab and document IDs), at most 512 requests,
six in flight and 48,000,000 returned bytes per grant, over public HTTPS without
credentials or referrer, refusing IP literals, ports, user-info and private-use
host names, at most 8,000,000 bytes each (read as a stream and cancelled at the
limit), and only for image, font or style-sheet bytes (declared or sniffed). The
service worker registers declarativeNetRequest session block rules
(`declarativeNetRequestWithHostAccess`, which Chrome documents as adding no
install warning) for this extension's own tab-less requests (`tabIds` none,
`initiatorDomains` the extension, XHR and other types) to private destinations:
localhost and `*.localhost`, IPv4 127/8, 10/8, 172.16/12, 192.168/16,
169.254/16, 100.64/10 and 0/8, any IPv6 literal, single-label names and names
under `.local`, `.internal`, `.intranet`, `.lan`, `.home`, `.corp`, `.test`,
`.invalid`, `.onion` and `.home.arpa`, with any user-info prefix skipped. Fewer
filters would exceed the API's 2 KB compiled-regex limit, so there are three;
JavaScript evaluates the same filters to classify URLs. A fourth block rule
refuses every plain-HTTP request of the extension's own, so each redirect hop of
a public fetch is HTTPS: a public name that resolves to a private address then
fails the TLS handshake before any HTTP request reaches it, unless the device
holds a certificate for that name (verified on Chrome 157 for a plain-HTTP name
mapped to 127.0.0.1). Chrome blocks every redirect hop the rules match before it
is sent, so public fetches follow redirects and the final response URL must
still be public HTTPS (verified on Chrome 157: a public redirect to 127.0.0.1
never reached it, while page navigation and page fetches to local hosts were
unaffected). Startup removes this module's earlier session rules and adds the
block rules; requests wait for that. If registration fails, the cause is logged
and public fetches refuse redirects for that worker's lifetime. A document on a
private host (its URL as `webNavigation.getFrame` reports it) may also have
resources fetched over HTTP(S) from exactly that host on any port, refusing
redirects, under a higher-priority session allow rule for that host that exists
only while such fetches run and is removed when the last one ends or its grant
is revoked (verified on Chrome 157: a capture of a `localhost:3000` page drew an
image from `localhost:5173` and reported one from `127.0.0.1:5173` missing). No
public fetch is in flight while any allow rule exists: public and local-host
fetches take turns in arrival order, each waiting only until its deadline. If an
allow rule cannot be removed, the cause is logged and public fetches refuse
redirects for that worker's lifetime. Host checks are lexical: names are not
resolved, so a public-looking name that resolves to a private address
(split-horizon DNS, or a public name pointing at 127.0.0.1) passes them, and a
device that holds a valid certificate for that name completes the TLS handshake.
The connection itself is therefore checked: every public fetch declares
`targetAddressSpace: 'public'` (Local Network Access), and Chrome fails it at
any connection, redirect hops included, to an address it classes as loopback or
local, before a request is sent on that connection. Through an HTTP proxy, where
Chrome does not see the destination's address, every such fetch failed, so
behind such a proxy a resource the page's own fetch cannot read is reported
missing. Chrome ignores the option while its Local Network Access checks are
disabled, and a `Request` then does not reflect it; `resources.ts` builds each
public request's `Request` from the options it sends, fetches nothing public
unless that reflects the option, and logs the condition once at startup, which
leaves only the page's own local host. Local-host fetches declare nothing: their
destination is the private host the user is capturing. Verified on Chrome for
Testing 155, 157 and 158 with a local fixture (2026-11-19): a capture of a
public page drew a public CDN's image and left empty an image on a public name
that resolves to a loopback HTTPS server with a valid certificate, directly and
through a public redirect, and that server received no request; the previous
build drew both on 157. The lexical rules, the session block rules and the
turn-taking stay as a second barrier, since the capability check reads
reflection, not a refused connection. Requests carry no cookies, other
credentials or referrer, so a public site (a bank, say) sees only an anonymous
request. A resource behind a refused or blocked redirect, or a connection that
is not public, is reported missing unless the page's own fetch read it. Each
request carries its requester's deadline: a request waits for one of the six
slots, and its fetch runs, only until the earlier of that deadline and the
grant's end, and one whose deadline passes while it waits is dropped without
taking a slot. Revoking a grant at the snapshot's end aborts its requests.
`resources.ts` shares the snapshot's pure resource limits, address-space helper
and capped reader in `snapshot/resource-rules.ts`, while isolated-world Blocked
Sites checks live in `url-exclusions.ts` (shared by `snapshot.ts` and
`video.ts`). A font waits at most 1.5 seconds and any other resource 5 seconds,
both within the snapshot's deadline; a resource that does not arrive is reported
missing, never a failed capture. A data: resource is decoded in the page under
the same byte limit as a fetched one: a payload longer than the longest encoding
of that many bytes is reported too large before anything is decoded, and output
bytes are capped at the limit. New reads and inline decodes stop starting at the
resource cutoff. Late read and decode results are discarded as
`deadline-exceeded`. Stylesheet text reads also stop waiting at their cutoff, so
snapshot assembly can still use resources that finished on time. Fetched style
sheets share the same concurrency bound. A document's inlined resources and
fetched sheet text share a 40,000,000-character budget; images are re-encoded
only when much larger than shown or when they would not fit. Resources read for
a document are reused by its next captures, up to 32 MB per document, held in
the snapshot bundle's own module state and dropped when page-runtime retirement
removes a bundle of another build. A render request (snapshot markup and
child-frame images) whose JSON exceeds 60,000,000 UTF-8 bytes, under Chrome's 64
MiB extension message limit, is refused before it is sent to the offscreen
document.

A visible image or canvas that could not be included is labeled in its own place
("Image not loaded" or "Canvas not readable"), so content painted above it stays
visible. A canvas with a zero-sized bitmap keeps its CSS box and background
without a label. If its bitmap cannot be exported, Capture draws a translucent
warning in its paint layer, leaving the page behind it visible through clips and
transforms. The element is still the captured one, so input there keeps the
ordinary guards. An image source over the 8,000,000-byte inline limit (up to
32,000,000 bytes) is drawn once at its shown size, its first frame for an
animation; one that cannot be redrawn is reported too large. Missing CSS
backgrounds, faces and style sheets are reported to the extension console, as
the 2026-11-07 fallback-font decision has fonts reported. They are not only
cosmetic, however: the image lays out the snapshot, so a missing sheet, or a
fallback face with different metrics, can move or reflow what the image shows,
while input still hits the live layout. This is a current limit pending a
product decision; the image is not marked where its layout may differ. A missing
resource counts as visible only when the viewport shows what it was for: an
image or canvas in view, a background of an element in view, or a font face that
text in view draws with, that the live page itself loaded and that no other
saved source of its family replaces.

The offscreen document (`offscreen.ts`) draws nothing. It frames
`renderer.html`, hands it one message port once it has loaded, and passes each
render request over that port with a reply port of its own for the answer. The
renderer acknowledges the port; a frame that has not done so two seconds after
loading is reported as a renderer that did not start. Like a document that does
not open, that fails the whole operation rather than one page's image: a render
answer says whether one image failed or the renderer could not be used.
`renderer.html` is a manifest sandbox page: Chrome gives it an opaque origin, no
extension APIs and a process of its own, so a page's markup is laid out and
painted outside the process that runs the service worker and the extension's
pages, and closing the offscreen document ends that process with whatever it was
still drawing. One renderer draws successive images, of any tab, while its
offscreen document stays open (above). More renderer frames would not draw in
parallel: Chrome runs every sandbox page of the extension in one process
(measured). Its canvases are created to be read back (`willReadFrequently`), so
the renderer's own process draws them. An accelerated canvas is drawn by the
browser's GPU process, which keeps drawing after the document closes and holds
up every later canvas. Both are Chrome behaviors Capture relies on and cannot
check at run time (measured on Chrome for Testing 155, 158 and 160). Where they
do not hold, an overrunning render still fails at its limit. If the sandbox page
shared the extension's process, the renders behind it would wait for the next
document to open, until their own deadlines. If the canvas were still drawn by
the GPU process, the next document would open at once and the next image could
itself overrun while the first was still being drawn. The limit bounds what one
image costs other tabs, not what a page costs itself: each capture of such a
page fails after holding the renderer and one processor core for up to five
seconds. Drawing on the processor is also slower than on the GPU for
filter-heavy content, so a page that drew in time before can now overrun. A
renderer that dies between images is noticed only as the next image's overrun.

The renderer (`renderer.ts`, with the markup construction in `raster.ts`) parses
the snapshot, makes it well-formed XML (an element whose name XML rejects is
renamed within its own namespace), rewrites selectors an image would match
differently (`:root`, `:defined`, `:focus`, `:focus-within`, `:focus-visible`,
`:link`, media features), adds a first cascade layer that disables transitions,
animations and scrollbars and restores two user-agent rules an image cannot
match: the focus ring on the element focus-visible live and the unvisited link
color and underline, since links in an image are inert (as layered normal
declarations they yield to every page rule, as the user-agent rules do), adds
Chrome's quirks style sheet for quirks documents and wraps the document in an
`<svg><foreignObject>` that carries its language, direction and root font size.
Each captured child frame's image replaces its owner element; an unavailable
frame stays empty under its overlay. The snapshot carries its document's native
pixel ratio. The outer `foreignObject` uses that ratio as CSS zoom: Chromium
lays out its descendants with the source's physical font metrics and compensates
the zoom when mapping back to SVG coordinates. This preserves CSS-pixel geometry
and avoids cumulative fallback-font line-height drift without changing source
styles or text. Each child document supplies its own ratio; output image
dimensions stay unchanged. The SVG is decoded as an image, which runs no script,
then drawn on a transparent canvas; when the snapshot carries `@font-face`
rules, the renderer yields one macrotask for queued `data:` font loads and
confirms a stable probe sample after 25 ms (continuing up to 1.5 seconds until
two consecutive checks match if a font redraws). Whether the image drew anything
(any pixel with nonzero alpha) is read before the canvas color goes under it and
Capture's overlays (unavailable regions, the caret and file input labels) go
over it in measured source order. The canvas color is a fact of the snapshot's
`root`. Live, the color of the root element's background covers the whole
viewport, and the body's stands in for it when the root has neither a background
color nor a background image; in the image a background covers only the root
element's box, so that color is filled under the image. A top document without
one gets white. A child frame's image gets its canvas color only when that color
is opaque, and otherwise stays transparent so the parent shows through: the fill
goes under the image, and a translucent color would be painted twice where the
root's box already paints it. The fill covers the whole frame, including where
the live frame draws a classic scrollbar. These canvases still differ from the
live document. A child frame's translucent canvas color shows the parent outside
the root's box. A root background image is drawn only inside the root's box. A
canvas that Chrome paints from `color-scheme` alone is not modeled: a dark top
document without a background color gets white, and a frame whose scheme differs
from its owner's shows the parent across the whole frame. A snapshot cannot
carry a file input's chosen files, so its copy of such an input draws no label
text and the capture draws the live label (the file's name, or how many files)
after the button, where the input is exposed. A top image that drew nothing
where the measured document pictures non-frame elements is an explicit capture
failure. The check catches only a completely empty render: any painted pixel
counts as drawn, including a root or body background inside the snapshot, so a
render that lost its content but kept such a background passes it. A document
whose snapshot inner size differs from its measured viewport fails its capture:
the window resized during capture.

The image is content the page shapes, not an independent view of it. Page style
sheets are carried into it as text, and whatever differs between the image
document and the live one stays something a page rule can select. A style sheet,
including one a third party injected, can therefore make the image show text or
controls the person does not see, or leave out what they do. The snapshot's
marker attributes and the cascade layer cannot be named or forged (above). The
rest stays open, and closing it would need every page selector parsed and
rewritten, which Capture does not do. Among the differences a rule can use:

- the `<svg>` and `<foreignObject>` ancestors every image has above `<html>`
  (`svg .x`, `* > * > html .x`, `.x:not(svg *)`): they must be SVG elements, in
  the namespace the page's own inline SVG uses;
- elements the snapshot adds, renames or removes, reached without a name: a slot
  wrapper or renamed element (`#host > *`, `:not(p)`), a flattened shadow tree's
  content, which document rules reach in the image, the wrappers around scrolled
  text, the `<meta>` and `<style>` elements the snapshot and rasterizer add,
  `<img>` in place of frame owners, and removed scripts
  (`body:not(:has(script))`);
- attributes the image needs under fixed names or values, or without: inlined
  `data:` URLs (`img[src^="data:"] ~ .x`) and absolute link targets, `xml:lang`,
  emptied `srcset`, live form state written as attributes, and the event handler
  and loading attributes the snapshot drops;
- state an image does not have: `:hover`, `:active`, `:target`, `:visited`, and
  media features other than those rewritten above.

The input guards do not detect such a difference: an action hit-tests the live
page and compares element identity and geometry with the measured layers, never
appearance. What the image shows is evidence about the page, not proof of what
the person sees. Selector rewriting is by pattern over the whole sheet text, so
a string such as `content: ":root"` is rewritten too and draws the marker's
name.

The image approximates the live viewport: quirks-mode layout an XML image cannot
reproduce, canvases whose pixels cannot be read, resources a server refuses or
redirects to a private destination, missing sheets and faces, sub-pixel text
differences and content that changes during capture remain. It does not
establish page readiness or application acceptance. A background tab that was
never shown is captured as it is: Chrome gives it a different viewport height
from the one it gets when shown, and natively lazy images that wait for the tab
to be shown are empty boxes, as in the live tab at that moment. Images a script
loads when an IntersectionObserver reports them in view are loaded, because the
page runtime delivers those notifications while the tab is hidden (below). Its
videos are held unless a task opened the tab; one without a frame or poster is
marked “Video not loaded” (above). The image is drawn at CSS pixels at any
device pixel ratio. A find_text match is selected live, but the image does not
draw the selection. Measured on 200 live sites, see `evals/fidelity/README.md`.
Extension 0.70.0 changes Capture internals and adds only the
`declarativeNetRequestWithHostAccess` permission, which Chrome documents as
showing no install or update warning. It needs no Worker or MCP schema change
beyond the Worker that 0.69.0 already requires.

Capture's document-start MAIN-world page runtime owns hidden animation,
resize-notification and intersection-notification advancement in
`extension/dom-capture/scheduler.ts`. `bootstrap.ts` installs it before page
scripts, with the page-world load listeners of `page-loads.ts`; `index.ts`
consumes its validated state through `messages.ts`. The runtime must not know
paint, input, sockets, authentication or site-specific application state.
Existing dependency rules restrict its imports to Capture's message contract.

One advancement shares a 32ms work-start budget and 256 callback/effect starts,
with at most 256 resize measurements and 256 intersection computations. Stage
priority rotates between resize, animation-frame callbacks, finite
document-timeline effects and intersections. Resize measurements rotate over up
to 4096 observed targets in 256 active observers; intersection computations
rotate over up to 16384 observed targets, and remain pending until one full pass
over them changes nothing. Gathered resize entries precede all resize callbacks
in that round; undelivered batches are retained and served before new
measurements. Callback-induced geometry waits for a later advance. These bounded
rounds do not reproduce the browser's entire rendering-update/resize-loop
algorithm. Application callbacks are not preemptible; the start budget is not a
hard return-time guarantee. Global registry exhaustion and unexpected
measurement failures fail the document operation with their concrete cause. An
application callback the runtime runs that throws is counted and reported to the
page through `reportError`, as the browser reports exceptions from its own
deliveries, and the round goes on. A page result then carries `script_errors`:
how many callbacks of the page and its frames threw during that capture. Only
the count crosses to the model; an exception's text is page-controlled, and a
third-party frame could otherwise address the model through it. The runtime
installed at document start binds the native `reportError`. One installed after
page code binds whatever function the page left there, so a page wrapper that
throws fails the capture as before, and where the page removed it, errors are
counted without being reported. An exception is reported in the window whose
wrapper ran the callback, which differs from the browser only when the callback
was created in a different same-origin frame from that wrapper. Deploy the
compatible Worker before loading extension 0.71.4.

Hidden resize delivery supports resolved, single-fragment HTML CSS
content/border boxes in horizontal writing mode. Non-replaced inline and
unrendered targets have zero boxes. SVG/foreign-document targets, vertical or
multi-column layouts, device-pixel observations, reserved gutters, unresolved
dimensions and potentially scrollbar-dependent boxes remain unsupported.
Explicit `scrollbar-width: none` avoids the scrollbar dependency; rounded
integer client metrics are not treated as proof of a zero gutter. Measured entry
data is immutable; no native device-pixel size is invented, and a consumer
requesting that unsupported field fails the document operation. Neither image
promises nor page visibility are replaced.

The stable public observer wraps a native observer that remains registered while
hidden. The wrapper holds targets weakly, as the native observer does, so a
target the page drops can be collected. A collected target leaves its observer
when its finalization runs or a pass over the targets finds it; at the
4096-target and 256-observer limits, collected targets are pruned before the
runtime gives up. Visible ownership uses native delivery without filtering or
recreating native observers when background synthesis has not diverged from
native state. Native observers are recreated with generation identities only
when visibility handoff reconciles background synthesis or a dropped hidden
batch, suppressing one duplicate handoff delivery per target before returning to
pure visible pass-through; unobserve/disconnect cancel retained work. Both
observer wrappers keep WebIDL-compatible constructor metadata (`name`, `length`,
`Symbol.toStringTag`) and enumerable prototype methods and getters (excluding
`constructor`), and `requestAnimationFrame`/`cancelAnimationFrame` keep their
native `name`, `length`, and WebIDL callback receiver semantics, so page
patchers that enumerate observer instances (such as Angular's Zone.js
`patchClass`) retain all observer methods and attributes. This is an
extension-owned notification adapter, not a claim of native implementation
identity.

Hidden intersection delivery follows the update intersection observations steps:
the root is the implicit top-level viewport, a Document's viewport or an
Element's padding box when it clips (else its border box), grown by the root
margin; the target's bounding box is clipped, edge-inclusively, by each
containing-block ancestor up to the root whose overflow or paint containment
clips, on the axes it clips, with nested scroll containers and a scrolling root
grown by the scroll margin (Chrome grows a scrolling root by both margins and
reports only the root margin in `rootBounds`). Fixed and absolute positioning
skip ancestors that are not their containing block; a root outside the target's
containing-block chain, or an unrendered target, does not intersect. As in
Chrome, a target is intersecting only at or above its first threshold. An entry
is delivered on the first computation after `observe()` and whenever the
threshold index, intersection or IO v2 visibility changes (background entries
report `isVisible: false`). Entries carry read-only, non-enumerable fields over
the native entry prototype, with native `DOMRectReadOnly` rectangles;
`takeRecords()` drains them. The native constructor validates and normalizes
options, and the wrapper's `root`, `rootMargin`, `scrollMargin`, `thresholds`,
`delay` and `trackVisibility` are the native observer's. The implicit root of a
child document is the top-level viewport, which a frame cannot measure, so those
observers and targets in another document are left to native delivery.
Transforms are approximated by bounding boxes, and clip-path is ignored.

As with resize, each wrapper keeps a native observer registered with the same
targets. Native and background entries pass one per-target notification state,
so a native entry repeating a background delivery is suppressed and visible
documents see the native entries they always did. At the hand-off to visible,
undelivered background entries are dropped and an observer whose page received
background entries gets a fresh native observer, whose initial computation is
filtered against what the page saw; otherwise the old native observer could stay
silent about a change back to its own stale state. Retirement and exhaustion
renew those observers too and then pass native entries through unfiltered, which
can repeat the page's current state once. The wrapper holds targets weakly, as a
native observer does, so a target the page drops is collected and leaves the
16384-target count; the count is checked before a target reaches the native
observer, so an exhaustion that renews the native observer cannot drop it.

A lazy loader usually swaps an image's source inside the callback, and a still
page would settle 250ms later, before a slower response arrives. After a
background delivery, up to 64 images (an intersecting target that is an image,
or the first eight images inside it) keep advancement pending for at most 1.5s
while one is in the viewport, not natively lazy, and not yet complete. On a
still page, a capture then draws a script-lazy image that answers within about
1.5s (measured: without the wait, one answering after 400ms was missing); one
slower than that is drawn as the empty box it still is. CSS background images a
callback assigns are not awaited.

Deferred runtime work or unsupported measurements keep `settling: changing`. The
scheduler reports unsupported geometry separately from queued work. Either
signal resets the quiet interval. A persistent layout warning retains the full
two-second observation budget, including for delayed updates with no loading
indicator. This budget does not guarantee application readiness.

The last advancement's unsupported measurement reasons, from each document that
is still in the image, are reported in the page result as
`background_layout_incomplete`. The runtime that reports them runs in the page,
which can rewrite it, so the extension keeps and the Worker's contract accepts
only the phrases in `BACKGROUND_LAYOUT_REASONS`, which a test matches against
the runtime's source; anything else is dropped. They describe incomplete
background advancement, not unavailable source content or application readiness.
Nothing is drawn over the image for them, and no input is refused because of
them: the elements are captured, only a size the page observes may differ from
the shown tab. Monitor images carry no such notice. Deploy the compatible Worker
before loading extension 0.71.6; extension 0.71.7 keeps only these phrases. A
callback's arbitrary effects cannot be bounded to its observed target, so
callback exceptions are not converted into target-sized unavailable regions.

There are no public inspection, DOM activation, range editing, text-typing,
focus-traversal, copy, paste or option-selection tools; no model, task
lifecycle, trace or report store.

The bridge multiplexes up to eight outstanding commands by request ID on the
account's socket. Response chunks remain ordered within each request and may
interleave across requests; the existing 32-MiB character cap applies to each
response. Deadline-expired requests drain their own response without retaining
its content or releasing their budget slot early; other tabs remain usable. The
extension holds the affected tab's lock until execution actually finishes. From
the extension build that ships `parseBrowserRequest` onward, a valid new command
envelope targeting the connected installation whose command type or parameters
are unknown to the extension replies with an explicit `not-attempted`
`unsupported-browser-command` error and keeps the socket open (extensions
shipped before it still close with `4008` until updated, and socket control
messages remain strict). Malformed frames, pre-handshake commands, duplicate
in-flight request IDs, misrouted browser IDs and other shared socket/protocol
failures still terminate the connection. Tab listing and opening background tabs
do not acquire capture/input locks.

Each browser socket carries its session hash, absolute expiry and access
revision. Existing KV sessions without a stored timestamp use the key's original
KV expiry. A one-time migration preserves accepted sockets with an established
session binding that remain attached through the update. Installations without
that proof require explicit Connect. The account bridge checks session and
installation access at upgrade and dispatch even when a racing request already
read the cookie from KV. Removal replaces the access revision. Enrollment
requires authentication newer than the removal or prior enrollment so a replayed
sign-in cannot restore access. Bulk data deletion also fences sign-ins that
predate the deletion. The alarm closes idle expired sockets and expires old
session revocations.

The service worker owns one authenticated socket and its 20-second heartbeat.
Before opening a socket, it checks the profile's authorization through
`POST /browser/browsers?browser=<installation>` with the extension Origin. A 401
or 403 stops recovery and the toolbar opens Connect. A typed removal close also
stops recovery. A successful explicit Connect enables recovery again. Network
loss continues to use the existing bounded retry path for a current grant. The
toolbar keeps the black Ventrilo mark and overlaps its lower-right corner with a
red status dot by default. It requests green only for a confirmed open socket.
Observing that socket close queues red before local cleanup or retry. The
accessible title describes the status. The extension skips superseded toolbar
updates that have yet to start and completes in-flight icon and title writes
before a newer update starts.

Extension recovery keeps the retry budget, next attempt time and stop state in
local extension storage. A 30-second alarm can wake a terminated worker during
recovery. There are at most six retries. A confirmed socket with a heartbeat
after one minute replenishes the budget. Recovery keeps pending responses on
their original socket and preserves existing execution locks. A closing socket
gets a finite grace period, and the first terminal outcome owns cleanup.

A paired loopback extension treats a stopped Miniflare server as normal. It
checks `/health` without credentials, briefly at one-second intervals on first
wake or disconnect and then on the existing alarm. A new local launch timestamp
resets backoff or exhaustion once, saved with the attempt reservation. This is
only a scheduling hint. Session, grant and handshake checks still apply. Manual
stops, removal, deletion, authentication and protocol stops take precedence.
During startup, local MCP discovery can wait up to two seconds for a matching
browser. Only the catalog lookup is repeated.

When the hosted Monitor has no online browsers, or other browsers are online but
this Chrome's extension reports no open connection (it identifies itself only
over one), it probes the local extension for a reconnectable pairing. Only the
extension's own answer for the browsers now online counts as that report; no
answer in time, or one read for an earlier set, offers no action. The extension
answers the same way while its connection is still opening, so the action can
show until the account lists this browser online. A locally removed or unpaired
browser shows Connect. With other browsers online the header keeps the account's
online count beside the action; Home's setup cards stay unchanged because a
browser is online. An explicit click in the current Monitor document requests
the same grant check and retry reset used by the toolbar. A missing grant opens
Connect with a return to Monitor. Extensions without the capability use the
existing Connect link. The installation probe and socket protocol stay
compatible across release order.

The extension keeps at most 16 redacted transition records in session storage.
The Worker logs upgrade and termination outcomes for live tailing, keyed by the
short browser installation ID when available. Heartbeats are excluded from logs.
Static/build checks do not establish runtime rendering or input correctness.

The existing explicit HTML-label association remains the supported way to
address a native combobox through its label. Presentation wrappers alone do not
establish editing ownership.

The hosted Monitor serves its HTML, JavaScript, CSS and favicon after Ventrilo
sign-in. Composition imports the extension's base icon directly from
`plugins/ventrilo/assets/icon.svg`. Monitor HTML requests no proxy
transformations and allows same-origin scripts. Every asset request passes the
Worker's session check. Tooling builds the HTML, JavaScript and CSS before
typechecking. Composition owns their imports. A hibernating Durable Object
preserves live browser socket attachments. Connection presence follows the
socket lifecycle.

Composition redirects authenticated browser GET requests at `/` to `/monitor/`,
so a hostname-only visit or a sign-in return reaches the monitor. The `/mcp`
endpoint and non-GET root requests retain their existing MCP handling.

The first completed tracked browser-tool reply offers a strongly encouraged,
model-visible monitor invitation. Monitor storage owns an atomic per-chat
offered record in SQLite, independent of browser profile and screenshot
clearing. MCP appends the invitation to content after the operation (including
translated tool errors). Composition supplies a same-origin `/monitor/`
destination for the invitation. MCP shares one scoped URL builder between
`connect` and `open_monitor`. Embedded entries still use the MCP App resource.
The bounded invitation RPC can fail without discarding/replaying the browser
result. Offered is not proof of model receipt or user presentation. File-receipt
tools and invalid/missing activity IDs do not create invitations. The hosted UI
validates the query key and opens its existing viewer; an account-gated
single-chat endpoint supports links outside the first listing page. Task
revisions and user navigation fence delayed detail responses. Direct links may
view archived chats without altering their account visibility setting.

## Private ChatGPT plugin and shared monitor

The web page and ChatGPT MCP App mount the same exported `Monitor` component in
`extension/agents/monitor.tsx`. It owns the existing grid/watch morph,
navigation, settings and layout. `page.tsx` only applies the stored appearance,
mounts it, supplies the store and surface, and disposes resources. Shared views
must not import a host adapter or the MCP Apps SDK; `.dependency-cruiser.mjs`
enforces those restrictions.

Keep the shared monitor as the base for host specializations. Host code owns
capability discovery and host actions. A specialized view composes shared state
and presentation primitives at the view boundary, as `InlineMonitor` does with
the screenshot and worker roster. Shared components react to explicit
presentation state and available actions. Host-specific policy stays with the
adapter or specialized view that needs it.

`surface.ts` owns the small `MonitorSurface` contract. Optional actions describe
what this connected instance can do, rather than making views branch on a host
name. `inlineTask` distinguishes expanded presentation (absent), a compact
widget without an originating task (null), and a compact widget pinned to its
originating tool-result task (an ID). `app.ts` reads current `displayMode` and
host-context notifications; supported modes alone do not select presentation.
Unknown presentation stays compact until fullscreen is confirmed. Inline entry
and inline history traversal restore the originating task independently of
expanded browsing. The originating identity survives bridge reconnects.
`host.ts` selects the ChatGPT adapter at build time; ordinary web output omits
the host SDK. `app.ts` owns handshake, capability discovery, safe areas, host
link opening, task selection, authenticated monitor RPC and returning the
associated monitor to inline chat presentation. A future host feature belongs
behind a concrete optional action here, with a UI caller.

`inline-monitor.tsx` presents only that task's latest screenshot, title,
observed activity, task controls, and connection/error status; a root with
workers adds the screenshot's source label and a non-interactive worker roster.
Its header and roster use the same Live, Idle and Needs help labels and badge as
Home. It reuses the reference-counted Screenshot component and a bounded stage;
it mounts no history reel, slider, settings, task menu or account navigation.
Leaving expanded mode unmounts those controls and closes their local modal
state; Escape cannot navigate a hidden expanded view. Host/history selection
commits immediately without a transition snapshot of the previous presentation;
explicit grid/watch buttons retain their morph. A global inline entry asks the
user to expand, rather than choosing an unrelated account task. Web and
confirmed fullscreen retain the shared expanded monitor.

`client.ts` and the existing store, components, image admission queue and cache
remain shared. The web transport uses account-authenticated HTTP/WebSocket. The
client also uses Sign-in's hosted browser-identity entry for local file
controls, bound to the current web viewer's confirmed generation. The embedded
transport uses app-only `monitor_read` and `monitor_update`, reusing Monitor's
strict operation unions and the existing account DO routes for everyday Monitor
operations (snapshots, history, images, stop task, pin, archive, chat link,
browser rename, usage analytics, and task deletion). Composition supplies the
authenticated account; app input cannot select an account or invoke browser
execution. Security-boundary account-wide settings (`page-exclusions` / Blocked
sites, `delete-data`, `connected-app-revoke`, and `browser-remove`) require an
authenticated browser session in hosted Monitor (`/monitor/`) and are rejected
both by `monitorUpdateSchema`/`monitorReadSchema` and at the `AccountBridge` DO
boundary when invoked outside hosted Monitor; embedded Monitor Settings keeps
those controls discoverable via one-click `openLink` handoffs to hosted Monitor
Settings. The Bridge adapter uses finite metadata/image/mutation deadlines. A
timed-out action is not replayed. Embedded state refreshes every two seconds
while visible, stops on failure and requires explicit reconnect. Bridge
connection identities fence pending reads; host teardown uses page disposal. The
first snapshot binds the embedded viewer to its account data generation; every
subsequent embedded read and every embedded mutation carries
`viewer_generation`, and `AccountBridge` enforces `viewer_generation` on all
Monitor mutations and rejects stale views with HTTP 410 `{ stale: true }`, which
translates through `MonitorStaleViewerError` to end the embedded viewer.

The embedded image adapter returns bounded PNG data URLs, preserving the known
`img-src 'self' data:` constraint; web images retain Blob URLs. Both use the
same reference-counted cache. `navigation.ts` writes fragment-only selections to
support inherited-origin about:blank documents. An empty `#chat=` selects the
grid. All tasks writes that grid selection and updates the shared view directly;
it never assumes a previous grid entry in the host-owned session history.
Browser Back/Forward still read their selected fragment. The original morph
remains intact. These constraints carry forward from the deployed v6 surface;
they have not been reverified on this checkout.

MCP exposes `monitor_panel`, `monitor_read`, `monitor_update`, and
`ui://ventrilo/monitor-v28.html` only to verified MCP-Apps hosts (OAuth-verified
ChatGPT via `chatgpt.com` or Claude via `claude.ai`, excluding CLI refinements
such as Codex or Claude Code, and additionally requiring the
`io.modelcontextprotocol/ui` `text/html;profile=mcp-app` client capability on
modern `2026-07-28` requests). Non-Apps, CLI, loopback, and unverified hosts
never see those tools or the `ui://` resource in `tools/list`, `tools/call`,
`resources/list`, or `resources/read`, while `open_monitor` remains available
everywhere and returns the authenticated web Monitor link. Optional
`activity_id` is resolved at MCP through the existing account/native-session
admission, never accepted as a raw monitor key. The tool returns an
authenticated web task link and UI-only `monitorTask` metadata. A worker
resolves to its root-owned chat selection; its leaf activity remains the
execution handle. Missing root ownership fails explicitly. The adapter validates
the chat selection and opens the matching root task. An entrypoint without an
activity opens the account grid. A supplied activity that cannot be resolved
fails explicitly rather than selecting another task.

The versioned resource URI lets hosts load the current template after refreshing
their MCP catalog.

A task-scoped monitor offers Back to chat only when the host advertises inline
presentation and the selected task matches that instance's tool selection. It
requests inline mode and checks the returned mode. This is a presentation
request for the associated chat, not routing to an arbitrary conversation ID.
Global cards retain real Open chat links when available, and Link chat when
absent. Anonymized ChatGPT session IDs are never converted into URLs. Native
chat presentation, return and restoration remain unverified in the actual host.

Tooling builds the shared page twice and inlines the app's JS/CSS into one
resource. Resource metadata declares inline/fullscreen and no external network
or asset domains. The existing App/OAuth identity and private audience are
preserved. Browser execution and file bytes still require the owning extension;
the plugin does not install Chrome software. No package publication or Worker
rollout is implied by source/build availability. After an authorized rollout,
refresh the actual connected App catalog and reopen the resource before live
use.

## Self-hosted access-key authentication and loopback mode

Sign-in owns two mutually exclusive authentication modes selected by `AUTH_MODE`
(`firebase` default when Firebase variables are configured, or `access-key` for
self-hosted Cloudflare and local loopback deployments).
`src/sign-in/access-key.ts` is a zero-asset pure boundary (importing only
`node:crypto`) that defines the canonical 256-bit `vnt_sk_<payload>_<checksum>`
key format, constant-time SHA-256 verification, domain-separated
`keyFingerprint`, and ingress `AuthConfig` resolution. Bridge (`AccountBridge`)
and tooling (`scripts/self-host.ts`) import `src/sign-in/access-key.ts` directly
so Worker ingress, Durable Object socket/session enforcement, and self-host
generators share one invariant without pulling sign-in assets into Bridge.

In `access-key` mode, missing or malformed `SELF_HOST_ACCESS_KEY` fails closed
with HTTP `503`. All Firebase-token routes (`/signin/session`, `/signin/terms`,
and ID-token `/browser/enroll`) return `404`. Valid keys mint standard
`BrowserSession` cookies (`account: 'owner'`, `email: null`, no hosted Terms
gate) and OAuth 2.1 grants tagged with `keyFingerprint`. Rotating
`SELF_HOST_ACCESS_KEY` invalidates prior sessions, `/mcp` access tokens, OAuth
refresh exchanges, and live browser/viewer WebSockets in `AccountBridge`. Plain
HTTP `MCP_ORIGIN` is accepted strictly for `http://127.0.0.1:47821`, enforcing a
top-of-Worker `Host` allowlist on every request, disabling OAuth
`clientIdMetadataDocumentEnabled` (SSRF guard), and enabling single-use
60-second pairing codes (`POST /signin/pair` → `POST /signin/access-key`). When
`POSTHOG_PROJECT_TOKEN` is absent, composition emits
`<meta name="ventrilo-usage-analytics" content="disabled">` so web and embedded
Monitor hide the hosted usage-analytics setting.

## Local CLI zone (`cli/`) and loopback DNR exception

`cli/` is a standalone Node 22+ zone packaged into `dist/npm/` by
`scripts/build-cli-package.ts`. The entrypoint uses the public
`src/browser-bridge/index.ts` batch schema and key list to reject malformed
input before contacting Chrome. The extension still validates every request.
Other dependencies are CLI modules, `src/sign-in/access-key.ts`,
`scripts/verify-cws.ts`, Node core modules, Zod and `miniflare`.
`cli/local-server.ts` runs the exact compiled Worker module graph on
`http://127.0.0.1:47821` via the Miniflare 5 JS API (`cf: false`, telemetry
disabled, `unsafeLocalExplorer: false`, `unsafeTriggerHandlers: false`,
persistent KV/SQLite under `~/.ventrilo/data/`). `cli/setup.ts` extracts and
SHA-256-verifies the prebuilt static local extension (`localKey`), generates
`~/.ventrilo/access-key` (`0600` / owner-only ACL), and prints
exact-version-pinned MCP host configs. `cli/mcp-stdio.ts` registers as a normal
OAuth 2.1 Connected App so it remains individually revocable in Monitor
Settings. A stdio client can take over after the server it borrowed exits, only
before the first authenticated request for a new input line. It discards the old
MCP session and verifies the replacement before sending credentials. A failed
send never triggers takeover.

In canonical local loopback extension builds (`http://127.0.0.1:47821`),
`extension/dom-capture/resources.ts` registers one static `ALLOW` DNR session
rule on reserved ID `500` (outside both block IDs `1..4` and dynamic allow IDs
`>= 1000`) for `^http://127\.0\.0\.1:47821(?:/|$)`. Public snapshot resource
fetches keep `targetAddressSpace: 'public'` and `credentials: 'omit'`, which
Chromium enforces on every redirect hop before connecting to loopback.

## Chrome Native Messaging bridge (`extension/native-bridge.ts`, `extension/local-cli-control.ts`, and `cli/native-*`)

For local CLI automation with zero open TCP ports and no Ventrilo Cloud sign-in,
`extension/native-bridge.ts` maintains an opt-in Chrome Native Messaging port
(`ai.ventrilo.browser_control`) alongside the existing WebSocket bridge. On
Chrome Web Store and non-local builds, `nativeMessaging` lives in
`optional_permissions` (only unpacked `--local` builds promote it to required
`permissions`), and `extension/local-cli-control.ts` gates both the bridge and
its 30-second watchdog alarm (`ventrilo-native-bridge-watchdog`) on
`chrome.permissions.contains({ permissions: ['nativeMessaging'] })`. Users
toggle access on the no-login hosted `/local-cli` page (auto-opened by `init`),
with a branded extension-bundled fallback page (`extension/local-cli.html`) when
Chrome requires an extension user gesture for `chrome.permissions.request()`.

The bridge validates inbound action envelopes and payloads from `unknown` with
tolerant `zod` schemas (replying immediately with an explicit error for
unsupported actions), imports only shared wire schemas from
`src/browser-bridge/index.ts`, chunks responses over 600 KiB so screenshots stay
under Chrome's 1 MiB native message ceiling, enforces locally cached account
page exclusions while offline (hydrated per-element and serialized in
`chrome.storage.local`), mounts the blue in-tab Live Overlay with a local Stop
button (persisting Mode 1a and Cloud tab ownership in `chrome.storage.session`
so MV3 worker restarts preserve teardown without disturbing the other mode), and
delegates execution to `extension/service-worker.ts`.

If the host is installed but still starting, the CLI briefly rechecks missing or
refused sockets. Permission failures and all failures after a socket connects
end the request immediately.

On the host side, `cli/native-messaging.ts` owns 4-byte little-endian framing,
chunk reassembly, bounded newline IPC framing, per-home 256-bit
`~/.ventrilo/native-token` mutual HMAC-SHA256 challenge-response authentication,
OS manifest installation/home-scoped removal, and hardened Windows `run.cmd` +
JSON config shims (`native-host-config.json` + `boot.mjs`). `cli/native-host.ts`
bridges stdio to an owner-only Unix domain socket (`0600` in a `0700` dir,
atomically renamed into place and unlinked only when `(dev, ino)` still matches,
with ordered `$XDG_RUNTIME_DIR` and per-UID `tmpdir()` fallback candidates for
long `--home` paths) or a salted per-home Windows named pipe
(`\\.\pipe\ventrilo-bc-<32hex>`), consumed by `cli/actions.ts` (which writes
default scratch PNGs into owner-only `~/.ventrilo/captures/` with 24-hour and
200-file pruning). For Mode 1b local loopback MCP, `POST /signin/verify-server`
proves possession of the local `access-key` via HMAC-SHA256 (failing closed on
redirects) before `cli/pair.ts` or `cli/mcp-stdio.ts` submits credentials, OAuth
authorization codes, or Bearer tokens to `127.0.0.1:47821`.
