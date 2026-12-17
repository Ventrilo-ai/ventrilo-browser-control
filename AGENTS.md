# Working rules

Build the smallest clear implementation that meets the current requirement.
Every additional line, concept and dependency adds maintenance cost. Every file
has one owner and an obvious place to change it.

- **Tests and evals.** Unit tests use Node's built-in runner (`node:test`) in
  `tests/`, mirroring the zone they exercise; `pnpm test` runs them and
  `pnpm check` includes it. Test behavior through each module's contract, not
  its internals' incidental shape. Browser fidelity and action accuracy are
  measured by the eval suites in `evals/`, run on request against live sites;
  they gate nothing. Add no other test framework without a demonstrated need.
- **Explicit failures, local scope.** Keep one supported execution path. Isolate
  failures to the smallest region or operation whose bounds are known. Preserve
  usable results elsewhere and represent unavailable content explicitly. Never
  silently substitute, retry another implementation, hide a failure, or invent
  success. Fail the whole operation only when its shared prerequisites, safe
  bounds, global budget, or cleanup cannot be established.
- Use strict TypeScript for application and tooling code, following
  `TYPESCRIPT.md`. Root `.mjs` files are configuration for tools that load
  JavaScript configuration.
- Preserve user changes. Do not commit, push, or deploy without authorization.
- Keep the primary checkout on `main`. Use separate worktrees for branch work.
- Communicate directly: requirement, change, result, remaining limits. Explain
  observed failures concretely and distinguish implementation from verification.

## Implementation

Read `ARCHITECTURE.md` and relevant code before editing. Briefly state the need,
owner, placement, allowed dependencies, and what can be removed or reused. One
sentence is enough for a small edit.

Use the same controls and account operations for everyday Monitor actions across
web and plugin views. Route embedded mutations through the shared Monitor update
union with `viewer_generation` fencing. Every Settings instance must keep
account settings visible and discoverable, using the shared Settings controls
and operations for everyday settings (browser rename, usage analytics,
appearance) across hosts. **Security-boundary exception:** account-wide
security-boundary mutations (`page-exclusions` / Blocked sites, `delete-data`,
`connected-app-revoke`, and `browser-remove`) require an authenticated browser
session in hosted Monitor (`/monitor/`) and are not authorized by an MCP OAuth
app grant; embedded Monitor Settings exposes those controls via one-click
`openLink` handoffs to hosted Monitor Settings instead of executing them through
MCP `monitor_update`. Gate actions that require a particular device or host on
that capability.

For applicable HTML, CSS or browser JavaScript changes, consult
[Modern Web Guidance](.agents/skills/modern-web-guidance/SKILL.md) before
implementing and apply it within the repository's compatibility, strict
TypeScript, extension and MCP host constraints. Run the CLI with
`DISABLE_TELEMETRY=1` and the
[vetted version](.agents/skills/workflow/WORKFLOW.md#review-browser-platform-changes).

### Maintainability

Each file belongs to one zone. Cross-zone imports, including type-only imports,
use the owner's public entry. No cycles. Update `ARCHITECTURE.md` and
`.dependency-cruiser.mjs` together when boundaries change. Keep types and
invariants with their owner and give each shared module a specific purpose.

Prefer direct functions, ordinary objects, guard clauses, and explicit control
flow. Build specialized behavior by composing smaller primitives with clear
contracts. Shared primitives own common invariants, and specializations own
their host or feature policy. Dependencies point from the specialized code
toward what it composes. Keep the composition point small and put variation in
the layer that owns it.

Extract shared knowledge when real callers have the same contract. Give an
independent responsibility its own module when that makes the ownership clearer.
Avoid speculative abstractions, pass-through layers, and unrelated refactoring.
Remove superseded state and branches when the
[production compatibility policy](#production-compatibility) allows it. Check
imports, registrations, dynamic references, entry points, and configuration
before deleting code. Preserve a restore point before substantial deletions.

### Production compatibility

Preserve shipped behavior and user data across updates. Keep supported
extensions, hosted and embedded Monitor clients, and MCP hosts with cached
catalogs working with the new Worker. Keep new components interoperable with
supported older peers they can meet during rollout or rollback. If an older peer
lacks a new capability, keep existing operations usable and report the new
capability as unavailable. Keep stored data readable on upgrade and usable by
the intended rollback build, including data written by the new build during that
window.

Prefer additive changes and explicit capability or version checks at the owning
boundary. Keep one implementation of the behavior behind any compatibility
handling. When a contract needs replacement, deploy readers that support both
forms before writers start emitting the new form. Retire the old form after
affected clients and sessions have moved off it, affected data has been migrated
or remains readable, and the rollback target no longer needs it. Agree on user
impact, migration and recovery before intentionally breaking a shipped contract.
Remove superseded unshipped shapes as part of the change.

Use the
[workflow compatibility checks](.agents/skills/workflow/WORKFLOW.md#check-production-compatibility)
when changing a shipped contract or adding a feature across release boundaries.

### Runtime contracts

Validate untrusted input as `unknown` at its owning ingress. Keep public
contracts explicit. Use discriminated unions for distinct states. Do not use
`any`, unsafe assertions, non-null assertions, suppression comments, or disabled
lint rules. Catch errors only to clean up or translate them; preserve their
cause. Defaults are explicit product behavior, never substitutes for missing
requirements.

Do not add speculative model-facing restrictions. Put mechanical requirements at
the owning execution boundary. Keep authentication, current-target/document
checks, finite budgets, and cleanup. Performance claims require measurements.

### Repair completion gate

For every issue, record the violated invariant, its owning layer and the
observed cause. Separate confirmed evidence from hypotheses. Repair the smallest
shared mechanism at that owner; do not encode the triggering site, field label,
value or saved coordinate as an exception. Generalize the contract, not the
architecture beyond demonstrated need.

Before claiming a repair verified, retain a short evidence record in the
existing work document: invariant/owner/cause, changed mechanism, independent
review, live observations and remaining limits. Identify the exact source/build
and acceptance-policy revisions verified; changed revisions require renewed
verification of affected claims. The reviewer must challenge example-specific
branches and whether the observations exercise the claimed invariant. Before
running the authorized live comparison, choose a different case along a relevant
invariant dimension, such as control/layout, commit behavior or document
ownership; state what differs and what result would contradict the claim.
Preserve failed and inconclusive outcomes. A falsifying observation or
unresolved reviewer challenge keeps the claim unverified unless evidence
justifies a narrower claim. Static/build success, one successful example or
inability to reproduce the failure does not establish a general repair. Missing
evidence remains explicitly unverified. These are authorized live experiments,
separate from unit tests and evals.

## Browser execution

Classify each new MCP tool in its input schema and description. Account-scoped
discovery exposes connection status or tab metadata using the authenticated
account, and read-only product help (`get_ventrilo_help`) serves server-hosted
FAQ and reference guides. Both work before registration, read no page content
and create no Monitor activity or request. Require an activity for reading page
content (including screenshots), changing pages or tabs, and handling task
files. Feedback tools accept user-approved text through the authenticated
account grant before activity registration. Their descriptions require explicit
user approval, and the inbox applies account erasure and rate limits. Keep
activity registration, lookup and recovery separate from discovery. An exact
activity lookup surfaces lookup failures without falling back to the chat.
Account management for everyday embedded Monitor actions uses the authenticated
account grant only on verified MCP-Apps hosts (OAuth-verified ChatGPT/Claude and
`io.modelcontextprotocol/ui` on modern requests); security-boundary account
settings require a hosted Monitor browser session. Developer file diagnostics
require existing activity admission and a fail-closed attachment CDN allowlist.
Update the catalog contract test when intentionally changing a tool's activity
requirements.

Use the current direct browser catalog with current view references and pictured
page coordinates or the supported semantic control names. Operations are
sequential. Inspect the returned image and actual application content. Input may
occur before an error; never blindly replay uncertain input or substitute
another driver.

Judge every new tool by the same lens: if it acts on a tab, it takes the shared
`caption_title` and `caption` arguments from `tabInput`. Wrap the extended
schema in `tabTool` to require both in the MCP catalog. Accept omissions from
cached catalogs at dispatch.

Keep the webpage attachment tool, server instructions and packaged skill
consistent with
[the file attachment contract](README.md#attach-a-file-to-a-webpage). The
[file transfer diagnostics](README.md#file-transfer-diagnostics) require
explicit developer Worker opt-in and stay out of normal agent guidance.

Frame rendering, ownership and coordinate routing are internal. Uncapturable
frames, missing identities, and unsupported transforms become visibly labeled
unavailable regions when the parent can bound them. Keep the rest of the page
usable. Reject actions that intersect those regions before dispatch; revalidate
the live target and ancestor documents so input cannot pass through a moved or
new overlay. Never blank, remove, or rewrite source frames to obtain a capture.
Whole-page failure is reserved for an unmeasurable top document, unavailable
safe bounds, shared infrastructure/cleanup failures, and global budget
exhaustion. Write replaces ordinary native text fields; reject the affected
action on an unsupported editing surface, based on capability rather than site
names. Loading, stale views and validation errors alone do not mean unsupported.
Images render a snapshot of the page and do not establish application readiness.
A face or style sheet the snapshot could not load is logged for the operator
rather than reported as unavailable; it can reflow the image while input still
targets the live layout (a documented limit, see ARCHITECTURE.md).

There is no goal lifecycle or report workflow. The account cloud monitor owns
task/activity and file metadata in the existing Durable Object SQLite store.
Durable screenshot/image/file bytes belong to the owning extension profile
IndexedDB store; Cloudflare relays temporary bytes through the authenticated
connection without persistent cloud byte storage. The extension owns execution,
capture and local file persistence. Task IDs group observations, never native
host conversations or execution authority. After deployment, refresh the host
MCP catalog before exercising new or changed tools. Preserve the cached catalog
when verifying compatibility with it.

## Commands

- Setup: `pnpm install --frozen-lockfile`, then `pnpm hooks:install`.
- Format intentional edits: `pnpm format`.
- Unit tests: `pnpm test`.
- Set up, update or remove a developer Worker: follow README "Developer Workers"
  (`pnpm self-host --origin https://<your-dev-host> --out dist/developer/<name>`
  builds; deploying and deleting need the developer's go-ahead).
- Before handoff: `pnpm check` (formatting, types, lint, boundaries, unit tests,
  build).

Do not weaken checks to finish. Report changes, static/build results, and any
remaining limit. Static success does not establish runtime correctness.
