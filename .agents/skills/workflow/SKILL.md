---
name: workflow
description:
  'Harden and deliver a completed branch through the fresh-context hill-climbing
  workflow with long-term maintenance and forward-compatibility ownership
  (Simplify/Maintainability -> Correctness/Safety/Compatibility ->
  Tests/Verification -> Conditional Post-Hardening Simplifier on large
  branches), Tier-0 fast path, conditional rolling-deploy audit, and merge-ready
  handoff. Use when the user invokes /workflow or asks for the complete branch
  workflow.'
---

# Streamlined Hill-Climbing Developer Workflow

Run this after initial implementation is complete, using
[AGENTS.md](../../../AGENTS.md) (which takes precedence) and
[WORKFLOW.md](WORKFLOW.md) in the current checkout for shared scope,
[authority](WORKFLOW.md#authority), evidence, reporting, return paths, and
reviewer-transport mechanics. Read `WORKFLOW.md` once. Each review pass runs in
a **fresh context** (no inherited authoring conversation—via a fresh read-only
subagent, `codex review`, `claude -p`, or PR review per
[WORKFLOW.md](WORKFLOW.md#codex-code-review)) focusing on **one single concern
at a time**, followed by targeted repair only when real defects exist.

This invocation covers all applicable passes plus
[merge-ready](../merge-ready/SKILL.md) with the
[authority](WORKFLOW.md#authority) that grants; do not ask before starting the
next pass or stop while required CI checks are pending.

## Step 0: Fast Scoped Mechanical Gate & Risk Tiering

1. Establish [branch scope](WORKFLOW.md#branch-scope) once (base ref, merge
   base, open PR, whether `main` already contains any commits, changed file
   list, `git diff --stat`, owning `tsconfig`s, exact test commands, unrelated
   dirty work to preserve) plus a compact **Size & Complexity Ledger** (net
   production vs. test LOC, touched files `> 300` lines, and 1–2 existing peer
   helpers/contracts to reuse). Finish any incomplete requested behavior first;
   do not invent new scope. Reuse this pre-computed scope and ledger verbatim
   across fresh-context reviewers while the candidate is unchanged, and refresh
   affected paths, merge base, ledger, and commands after Step 0.5's
   `origin/main` merge or Wave A's repair batch.
2. Check reviewer transport availability (`codex`, and `claude` when needed) up
   front and tell the developer in your first update if one is missing.
3. Run **fast scoped** mechanical checks first:
   - `pnpm exec prettier --check --ignore-unknown <all-existing-changed-files>`
     — derive paths from `git diff --name-only --diff-filter=d <base>` (plus
     untracked files) so deleted paths and non-Prettier assets (such as SVGs) do
     not fail the check while Markdown/JSON/YAML edits are never skipped before
     push.
   - `pnpm exec eslint <existing-changed-ts-js-files> --max-warnings 0` (derived
     with `--diff-filter=d`)
   - `pnpm check:hygiene` (fast public-repo scan for tokens, internal IDs,
     emails, and placeholders)
   - Affected unit tests:
     `node --test --experimental-test-isolation=none <affected-test-files>`
   - Owning `tsconfig` typecheck
     (`pnpm exec tsc --project <owning-tsconfig> --noEmit`, running
     `pnpm build:extension` first when extension or visual assets are required)
     and `pnpm check:boundaries` when touching cross-zone imports; defer full
     `pnpm check` to Pass 3 (Wave B).

**Tier-0 Fast Path (`<= 60` changed production lines, no added or modified
cross-runtime, MCP, CLI/Native Messaging, wire, auth, or persistence boundary,
not a repair claiming verification under `AGENTS.md`'s repair completion gate,
and all mechanical gates green):**

- Exempt from local Wave A & B review passes; proceed directly to
  [merge-ready](../merge-ready/SKILL.md) (which runs its simplification fallback
  and reconciles automatic PR reviews).

## Step 0.5: Early PR Publication (Overlap Long Waits)

Do not wait until after local passes to start remote CI or automatic PR reviews:

1. **Publish early once:** Once the branch is reviewable, passes focused checks,
   and has no open PR yet, run
   [merge-ready](../merge-ready/SKILL.md#establish-the-change)'s setup,
   `origin/main` merge, and
   [ready-for-review publication procedure](../merge-ready/SKILL.md#publish-ready-for-review-while-validation-is-still-running)
   (GitHub issue linkage per
   [PULL_REQUEST_TEMPLATE.md](../../../.github/PULL_REQUEST_TEMPLATE.md),
   outgoing-diff secret/hygiene/artifact inspection, push, and ready-for-review
   PR creation—keeping a draft only while incomplete or known broken) so remote
   CI (`check`, `cli-smoke`, and `dependency-review` on `pull_request`) and
   automatic PR reviews (`chatgpt-codex-connector`) overlap local review passes.
2. **Batch Wave A/B repairs:** Avoid pushing intermediate commits per pass;
   batch all fixes into one repair push after Wave B (and Conditional Pass 4, if
   triggered; each push runs `pnpm check` in the lefthook pre-push hook and
   cancels the prior CI run). **Exception:** Never sit on a fix for a known
   defect in a PR that is already ready and green—someone may merge it at any
   time; say so in a comment on the PR and push that fix alone as soon as its
   focused checks pass.

## Wave A: Parallel Fresh-Context Reviews (Pass 1 + Pass 2 + Conditional Pass 3b)

Freeze the candidate (commit it when authorized, otherwise record `HEAD` and the
dirty diff and leave the checkout unchanged) and launch the applicable read-only
reviewers **in parallel**, each in its own **fresh, single-concern context**
pre-seeded with Step 0's base ref, changed file list, `git diff --stat`, Size &
Complexity Ledger, and validation evidence. _(Exception for massive
`> 1,500`-LOC PRs: run Pass 1 first, apply accepted structural simplifications
and deletions, freeze the updated candidate and refresh scope, and then launch
Pass 2 + 3b in parallel.)_

On a frozen candidate (no code edits in flight), authorized read-only browser
experiments from [test-branch](../test-branch/SKILL.md) may also overlap Wave A
(kept sequential with respect to each other per
[AGENTS.md](../../../AGENTS.md#browser-execution)).

### Pass 1: Simplification, Reuse, Brittleness, and Maintainability

Fresh-context read-only reviewer acting as the engineer who will maintain this
code over the next 2 years, focused **solely** on:

- Structural root-cause design vs. localized band-aid patches or fragile special
  cases; clean module seams, one owner per file, cross-zone imports through
  public entries, and [ARCHITECTURE.md](../../../ARCHITECTURE.md) /
  `.dependency-cruiser.mjs` boundary alignment.
- Reusing existing repo helpers/contracts instead of reimplementing; shared
  primitives own common invariants while host and feature specializations own
  their own policy
  ([maintainability rules](../../../AGENTS.md#maintainability)).
- Deleting unnecessary abstractions, single-caller wrappers, parallel
  state/flags, dead/superseded unshipped paths, and test-only production props.
- Flagging brittle heuristics, tight layout/ordering coupling,
  site/label/value/coordinate-specific exceptions, and obvious
  DOM/capture/Monitor/CLI/Worker hot-path or bundle regressions.

### Pass 2: Correctness, Safety, Compatibility, and Invariants

Fresh-context read-only reviewer focused **solely** on:

- Every task requirement, subtle edge case, race condition, finite budgets,
  current-target/document revalidation, and observer/listener/resource cleanup.
- Explicit failures with local scope (no silent substitution, driver fallback,
  hidden failure, or invented success); authentication, account grants, activity
  registration/admission, anti-spoofing, and fail-closed defaults.
- Strict TypeScript & runtime contracts ([TYPESCRIPT.md](../../../TYPESCRIPT.md)
  and [runtime contracts](../../../AGENTS.md#runtime-contracts): validate
  untrusted input as `unknown` at owning ingress, discriminated unions, no
  `any`, unsafe/non-null assertions, or suppression comments, preserve error
  causes), MV3 extension/CLI/Worker/DO/IndexedDB boundaries, Monitor shared
  controls & Settings parity, and
  [browser platform compliance](WORKFLOW.md#review-browser-platform-changes)
  when touching HTML/CSS/browser JS.
- **Backward & Forward Compatibility
  ([production compatibility](../../../AGENTS.md#production-compatibility)):**
  Older supported extensions, CLI/Native Messaging clients, hosted/embedded
  Monitor clients, and MCP hosts with cached catalogs keep working with the new
  Worker during rollout and rollback (additive changes, capability/version
  checks, append-only DO SQLite migrations, rollback-readable stored data), AND
  today's clients tolerate future server evolution cleanly without crashing.
- **Repair completion gate challenge:** When verifying a repair under
  [AGENTS.md's repair completion gate](../../../AGENTS.md#repair-completion-gate),
  explicitly challenge example-specific branches (site, field label, value,
  saved coordinate) and whether the live observations exercise the claimed
  invariant. Require completed live observations before Pass 2 closes (or run a
  targeted follow-up review on the tested candidate and observations) so the
  independent review actually evaluates them.

### Conditional Pass 3b: Rolling-Deploy and Forward-Compatibility Audit

Run **only** when the branch changes **`> 500` production lines AND crosses
shared wire, storage, MCP catalog, Native Messaging, or Durable Object contracts
across ≥ 2 runtimes** (for example: Chrome extension + local CLI + Cloudflare
Worker/DO + hosted/embedded Monitor UI). Skip for single-runtime or smaller
changes.

Fresh-context read-only reviewer acting **solely** as the 2-year maintainer
across rolling Chrome Web Store, npm CLI, Monitor, MCP host, and Worker deploys:

- Audit tolerant per-field/per-entry parsing of persisted and wire records,
  upgrade/rollback compatibility
  ([check production compatibility](WORKFLOW.md#check-production-compatibility)),
  reconnect/cold-start and cross-context locking handoffs, unknown-key
  preservation, and schema evolvability without cascading edits across unrelated
  zones.

### Consolidated Wave A Repair Batch

Merge all real findings from Pass 1, Pass 2, Pass 3b, and any automated PR
reviews from Step 0.5 into **one** deduplicated list, and evaluate them
holistically per [WORKFLOW.md#codex-code-review](WORKFLOW.md#codex-code-review)
(real? worth keeping? consistent across reviewers?); do not silently change
unrequested behavior. Apply minimal targeted fixes in a single repair batch when
findings are genuine point defects, or step back when they generalize into a
better overall architecture or an unfavorable cost-benefit trade-off; re-run
affected tests once. If Pass 1 caused a structural rewrite of a non-trivial
boundary, run a narrow delta Pass 2 check on only the rewritten boundary (or
targeted repair verification per
[WORKFLOW.md#codex-code-review](WORKFLOW.md#codex-code-review)).

## Pass 3: Tests and Verification

_(Wave B — runs once after the consolidated Wave A repair batch.)_

Run full `pnpm check` and `pnpm check:hygiene` (plus `pnpm build:cli` and
`node scripts/smoke-npm-package.ts` when touching `cli/` or npm packaging, and
`pnpm test:onboarding` when touching onboarding/extension-install/auth flows) on
the post-Wave-A candidate, refresh branch scope if Wave A repairs added or
renamed files, and spawn a read-only fresh-context reviewer focused **solely**
on:

- Ensuring every changed behavior, edge case, cleanup path, failure isolation
  path, and backward/forward-compatibility fallback whose regression a module's
  public contract can catch has a deterministic unit test in `tests/` (no fixed
  sleeps or over-mocking), while routing `live only` behavior (requiring a real
  browser, page, or hosted client) to [test-branch](../test-branch/SKILL.md)
  without turning `evals/` into gates.
- **Test signal & scope discipline:** Do not expand production scope or add
  speculative features during Pass 3. Prefer shared fixture builders and
  table-driven cases over copy-pasted JSON/mock scaffolding, and avoid
  duplicating assertions already covered by a dedicated unit test on the same
  seam.
- Confirming **both new tests and existing sibling test suites** for modified
  files were run and pass, along with full `pnpm check` (formatting, all `tsc`
  typecheck graphs, `eslint`, `depcruise` boundaries, `pnpm test`, and
  `pnpm build`), `pnpm check:hygiene`, `pnpm build:cli` /
  `node scripts/smoke-npm-package.ts` when applicable, `pnpm test:onboarding`
  when applicable, and
  [browser platform review](WORKFLOW.md#review-browser-platform-changes) when
  touching HTML/CSS/browser JS.

If real gaps exist, add/fix tests and re-run `pnpm check` and
`pnpm check:hygiene`.

## Conditional Pass 4: Post-Hardening Simplification (Large Branches)

Run **only** when the hardened branch exceeds **500 total changed lines**
(production + test) after Pass 3. Skip for smaller branches. _(Do not move this
ahead of Wave A/Pass 3: simplification works cleanly once requirements, edge
cases, and regression tests are locked in.)_

Spawn **one fresh-context, write-capable simplifier** (zero inherited authoring
or review history) seeded with the base ref, updated `git diff --stat`, updated
Size & Complexity Ledger, and exact verification commands, operating under a
strict **100% behavior-preserving** contract:

- **Eliminate real bloat across both production and test files:** Consolidate
  duplicated production helpers and shared Monitor/extension/CLI logic, narrow
  bloated dependency/option bags and internal-only exports while preserving
  [ARCHITECTURE.md](../../../ARCHITECTURE.md) / `.dependency-cruiser.mjs` zone
  boundaries, remove dead branches/types, hoist static per-render allocations,
  and replace copy-pasted test fixtures/mocks with focused builders and
  table-driven `node:test` suites.
- **Zero regressions allowed:** Preserve every task requirement, edge-case fix,
  error message and cause, explicit-failure/unavailable-region boundary, Monitor
  & Settings parity, authentication/fail-closed guard,
  [production-compatibility](../../../AGENTS.md#production-compatibility)
  (rollout/rollback) contract, and every unique behavioral test assertion.
- **Mandatory post-edit self-audit & verification:** Before finishing, inspect
  your own simplification diff line-by-line specifically for `try`/`catch`
  error-boundary scope shifts, subtle semantic changes, or accidentally dropped
  assertions, then re-run full `pnpm check` and `pnpm check:hygiene` (plus
  `pnpm build:cli && node scripts/smoke-npm-package.ts` or
  `pnpm test:onboarding` when applicable) until 100% green. If Pass 4 edits
  production code on a repair claimed verified under `AGENTS.md`'s repair
  completion gate or alters a non-trivial boundary, refresh affected
  verification / run a targeted review per
  [WORKFLOW.md#return-paths](WORKFLOW.md#return-paths).

## Live Verification, Stability Brake & Delivery

- **Live browser verification:** Load [test-branch](../test-branch/SKILL.md)
  when authorized live browser experiments or rendered/interactive Monitor UI
  evidence are needed. Never claim a repair verified without the `AGENTS.md`
  evidence record; missing live evidence stays explicitly unverified.
- **Stability brake:** If consecutive review passes keep uncovering new defects
  or race conditions on the same boundary, fixes are steadily adding complexity
  or state machinery, or a heuristic parser/detector exposes three or more
  independent failure modes, stop layering patches and step back to rethink the
  architecture or cost-benefit trade-off (use
  [interview-me](../interview-me/SKILL.md) only when genuinely unresolved
  product choices remain).
- **Delivery:** Write or update the tracked evidence record once from the
  surviving candidate when `AGENTS.md`'s repair completion gate requires it (for
  example in [ARCHITECTURE.md](../../../ARCHITECTURE.md), the relevant `docs/`
  guide, or the PR description when no dedicated work document exists), push the
  single consolidated repair batch, resolve PR threads, and finish
  [merge-ready](../merge-ready/SKILL.md) to satisfy PR/GitHub issue linkage,
  public-hygiene and task-artifact cleanup, and
  [its CI and readiness stopping conditions](../merge-ready/SKILL.md#stopping-conditions).
  Report using [WORKFLOW.md#reporting](WORKFLOW.md#reporting). This skill does
  not authorize merging, deployment, extension or npm publication, or production
  changes.
