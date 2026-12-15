---
name: test-branch
description:
  'Validate the behavior a branch affects with unit tests, authorized live
  browser experiments and a retained evidence record. Use for branch acceptance,
  not isolated test debugging or code-only review.'
---

# Test Branch

Validate all behavior affected by a branch, including unintended regressions,
not merely its changed files. Use the requested or approved scope to decide
which newly observed behavior is intended and deserves permanent coverage.
Finish with evidence and a concise report that states what is proven, what
failed and what remains unverified. Size the matrix, the evidence and the report
to the change.

[AGENTS.md](../../../AGENTS.md) owns the testing rules this skill applies: unit
tests use `node:test` in `tests/`, mirroring the zone they exercise; evals in
`evals/` run only on request and gate nothing; the repair completion gate
governs live verification.

## Scope

- This workflow may add or update unit tests. Include every affected behavior in
  the validation scope. Base new positive guarantees and permanent coverage on
  the requested or approved scope.
- Existing code, tests and observed behavior are evidence, not proof that a
  behavior is valuable. Follow
  [return paths](../workflow/WORKFLOW.md#return-paths) for unexpectedly costly
  behavior or flawed designs before making them a permanent test obligation.
- Production changes require implementation authority. Temporary probes, fixture
  pages and local artifacts are allowed; clean them up before finishing.
- Test behavior through each module's contract, not its internals' incidental
  shape. Do not reshape production for a test, and add no other test framework
  without a demonstrated need.
- Do not deploy, weaken assertions, or turn a local controlled scenario into a
  claim about a live site or a hosted MCP client.
- Preserve unrelated worktree changes. Record staged, unstaged and untracked
  state before and after the pass.

## Establish the comparison

Use the [branch scope](../workflow/WORKFLOW.md#branch-scope) and record the base
ref and SHA, `HEAD`, their merge base, and whether the checkout contains changes
outside `HEAD`. A narrower scope applies the matrix and validation to that scope
and its affected callers. If no behavior changed, run checks appropriate to the
changed artifacts (`pnpm check:format` and `pnpm check:hygiene` for
documentation), report behavior acceptance as not applicable and skip the
matrix.

## Build the behavior matrix

Inspect the complete diff, affected callers, the owning
[ARCHITECTURE.md](../../../ARCHITECTURE.md) sections and existing tests before
choosing commands. Translate file changes into caller-visible behavior: MCP tool
results and receipts, extension capture and input, monitor UI, stored files,
CLI/Native Messaging/local Miniflare, the Worker and bridge. Create one row per
materially different behavior or path:

| Behavior | Cases | Zone / boundary | Existing coverage | Required evidence | Risk | Result |
| -------- | ----- | --------------- | ----------------- | ----------------- | ---- | ------ |

For each behavior, consider the success path; explicit failure and unavailable
results; partial results that must stay usable elsewhere (AGENTS.md "Explicit
failures, local scope"); input that may have been sent before an error; frames,
documents and overlays; budgets, deadlines and cleanup; authentication; and
[production compatibility](../workflow/WORKFLOW.md#check-production-compatibility).
Prioritize by impact, regression likelihood and observability. For a small
change the matrix is a few lines in the conversation.

Absent narrower caller constraints, test features that operate on variable
inputs (such as web pages, frames, forms, layouts, domains, uploaded files or
varied runtime states) across diverse, realistic inputs spanning different
structures and non-happy-path edge cases. Do not exercise a single narrow or
synthetic fixture and call the feature broadly covered; when only one input or
template was tested, record the untested input classes as an explicit coverage
gap.

Probe adversarially rather than only walking happy-path rows: try to break your
own change by hitting interrupted or stale-view states, reloads, application
retries on fixture pages you own, empty/error boundaries and boundary budgets.
If testing exposes awkward synchronization or unexpected states that permanent
tests would merely freeze, follow
[return paths](../workflow/WORKFLOW.md#return-paths) before encoding them in
tests.

## Audit permanent coverage

Search `tests/` for existing coverage by affected module, public entry and
changed symbol. For each matrix row, name the covering test and the failure mode
it can catch; passing tests do not close a row whose changed path they never
exercise. Classify gaps as **automate** (a unit test through the module's
contract can catch it), **live only** (needs a real browser, page or hosted
client) or **eval** (a measurement for the eval suites, run only on request).

## Add permanent tests

Add or update `node:test` tests in the `tests/` directory mirroring the zone,
through the public contract, for material reproducible behavior. Run the
narrowest check first:

```bash
node --test --experimental-test-isolation=none tests/<zone>/<file>.test.ts
```

Then run `pnpm test` (and `pnpm build:cli && node scripts/smoke-npm-package.ts`
when `cli/` or npm packaging changed). Ask the developer if the intended
behavior is unclear.

## Live browser experiments

Rows marked **live only**, and any claim that a browser execution repair is
verified, need the authorized live experiments in AGENTS.md's
[repair completion gate](../../../AGENTS.md#repair-completion-gate) and "Browser
execution" rules. Run them only when the user has authorized live experiments
for this change; otherwise list the rows as unverified and continue. When
authorized:

- Identify the exact source/build revisions, active MCP catalog, and acceptance
  policy. Run the candidate on the side under test. For an updated-client case,
  load the candidate extension or refresh the host catalog as the case requires.
  For a mixed-version case, keep the recorded older peer or cached catalog in
  place and verify that it is still the one in use.
- Before running, choose a second case that differs along a relevant invariant
  dimension (control/layout, commit behavior, document ownership); state what
  differs and what result would contradict the claim.
- Use the current direct browser catalog with current view references and
  pictured coordinates or supported control names, one operation at a time.
  Inspect the returned image and the actual application content; an image does
  not establish application readiness. Never blindly replay uncertain input.
- Use tabs and fixture pages you own, close them afterwards, and leave the
  user's other tabs, drafts and profiles untouched.
- Preserve failed and inconclusive outcomes. A falsifying observation keeps the
  claim unverified unless the evidence justifies a narrower claim.

## Evals

The [fidelity](../../../evals/fidelity/README.md) and capture-paths suites
measure screenshot fidelity and action accuracy against live sites. Run them
(`pnpm build:eval`, then `pnpm eval:fidelity` or `pnpm eval:capture-paths`) only
when the user requests it; they gate nothing. Report their figures as
measurements, not as a pass.

## Classify failures before changing code

Classify each failure as a branch defect, expected induced failure, base-branch
failure, live-site change or environment flake. Rerun an apparent flake
unchanged once at most. Do not edit production code to accommodate a guessed
cause. When the request includes implementation, fix a proven branch defect at
its owning mechanism, add regression coverage and rerun the affected rows; for a
test-only request, report production defects without editing them.

## Record evidence and report

Keep logs, screenshots and receipts under the gitignored `output/<task>/`
directory as they are produced. When a repair is claimed verified, add the short
evidence record that AGENTS.md requires to the existing work document for the
area, following
[evidence and task artifacts](../workflow/WORKFLOW.md#evidence-and-task-artifacts).
Write that record once: in the full workflow, [workflow](../workflow/SKILL.md)
records it after the Wave A/B reviews close, from the candidate that survived
them; in a standalone run write it at the end of this pass. Inspect every
screenshot you cite; replace blank, premature or mislabeled captures.

Report in chat with the [reporting guidance](../workflow/WORKFLOW.md#reporting).
Keep these details, as far as they apply, in the existing record or under
`output/<task>/`, and link them:

1. resolved scope and base/head SHAs, including dirty state;
2. findings first, with severity and affected rows;
3. the completed matrix;
4. permanent coverage added or gaps left open;
5. exact commands and live experiments run, with the revisions they covered;
6. unit, live and eval results kept separate, each **passed**, **failed**,
   **blocked**, **unverified** or **not applicable**;
7. remaining limits, cleanup and final Git state.
