# Developer workflow

Shared reference for the [workflow](SKILL.md) skill and its stage skills.
[AGENTS.md](../../../AGENTS.md) holds this repository's working rules and takes
precedence over anything here; [ARCHITECTURE.md](../../../ARCHITECTURE.md) and
`.dependency-cruiser.mjs` own zone boundaries.

Use the stages that serve the requested outcome. Own implementation, applicable
checks, repairs and delivery using judgment; a stage transition is not a new
permission decision. For a standalone review, deliver findings. Ask when the
request and evidence leave a real user decision unresolved; when several such
decisions are open, or when the developer asks, use
[interview-me](../interview-me/SKILL.md) rather than one long list.

Before hardening costly behavior, check whether its user or business value
justifies its full implementation, correctness, testing and operating burden.
Consider a smaller guarantee or removal, grounded in product evidence. Retained
behavior must satisfy its safety, authentication, data-integrity and contractual
requirements. Apply the
[maintainability rules](../../../AGENTS.md#maintainability) throughout the work.

## Authority

AGENTS.md forbids committing, pushing or deploying without authorization.

- Invoking `/workflow`, or asking to make a branch merge-ready, authorizes the
  [merge-ready](../merge-ready/SKILL.md) writes: commits, ordinary pushes, the
  pull request (opened ready for review or marked ready), its title and
  description, GitHub issue linking, a PR monitor for this PR, comments on this
  PR, review-thread replies and resolution, and CI reruns. It also authorizes
  the Codex and Claude reviews below, including the relevant repository context
  with credentials and unrelated data excluded. These need no further approval
  inside the run.
- Nothing here authorizes merging, force-pushing, deleting branches, approving a
  PR, enabling auto-merge, deploying a Worker, publishing an extension or npm
  package, or changing production state. Ask separately.
- The live browser experiments in AGENTS.md's repair completion gate are
  authorized experiments: run them only when the user has authorized them for
  this change. Missing live evidence leaves the claim explicitly unverified.
- Standalone stage skills other than merge-ready gain no commit or push
  authority from this document.

## Work efficiently

Reducing end-to-end time to a correct, reviewable result is a goal for every
skill invocation. Notice how long each check, review, and CI step actually takes
as you go, carry that understanding forward across turns, and use scoped checks
and batching to minimize total end-to-end latency for the whole task. Developers
commonly invoke these skills individually; optimize the requested skill rather
than assuming a hands-off run of the whole workflow. Batch related work, overlap
independent operations, or use bounded delegation when the expected benefit
outweighs coordination, resource contention and likely rework. Parallelism is an
option, not a quota. Preserve required checks, decision boundaries and ownership
of shared resources.

Reuse available scope, settled decisions, findings and evidence from earlier
work when the relevant code, environment and inputs still match; refresh only
what changed. Do not require earlier stages to have run or launch extra stages
just to create concurrency.

Size each stage to the change. A two-file fix does not need the review depth,
ledger or evidence of a change to a wire contract, persisted state or the
Worker/extension/CLI boundary. AGENTS.md's repair completion gate applies at any
size. A stage that does not apply gets one clause in the final report.

A subagent starts without this conversation, repeats discovery already done, and
returns a summary that must be checked. Start one when independent work is large
enough to repay that: a read-heavy investigation across many files, or separate
fixes with separate owners. Keep a coupled patch, a lookup and anything
finishable in a few tool calls yourself. Give a subagent the goal, what is
settled, the paths and commands that work here, and what to return, and hold its
result to the stage's own standard.

### Branch scope

Every stage skill uses the same scope unless the developer names a narrower one:
the whole branch, meaning every commit since the merge base plus staged,
unstaged and untracked work. Resolve the comparison base from a ref the
developer names, then the open PR's base, then `main`. A pushed feature branch
tracks its own remote ref, so its tracking upstream is not the base. Fetch the
base before computing the merge base when it comes from PR metadata or `main`.

Establish this once: base, merge base, `HEAD`, whether the checkout is dirty,
and whether `main` or an open PR already contains some of the branch's commits.
Later stages reuse it until `HEAD` or the dirty state changes. Check the PR and
`main` state before running validation, so a run is not spent on commits that
have already merged. A narrower scope covers that delta and its affected
callers; say so in the report instead of claiming the whole branch.

### Schedule around dependencies

The stages define completion requirements, not a requirement to serialize all
work. In a full workflow, complete routine simplification, standards repairs and
applicable [browser platform review](#review-browser-platform-changes) before
expensive acceptance where practical. [workflow](SKILL.md) and
[merge-ready](../merge-ready/SKILL.md) reuse evidence that still covers the
candidate.

Once the scope is settled and a coherent patch passes focused checks, Merge
Ready's branch/PR setup, `origin/main` integration, and pushing to open a PR
ready for review (not draft) start CI (`check`, `cli-smoke`, and
`dependency-review` on `pull_request`) and the automatic Codex pull request
review (`chatgpt-codex-connector`) together while local work continues on the
same recorded candidate. Keep a draft only while the change is not yet
reviewable: the implementation is incomplete or known to be broken. Early ready
publication is not merge-readiness: state completed vs. pending reviews and
checks in the PR description, and enforce all reviews, local checks, and CI
checks via [merge-ready](../merge-ready/SKILL.md) before handoff.

Three orderings avoid repeated work:

- **Run authorized live experiments before final repair closure.** A live
  observation finds defects that unit tests and code reviewers miss, and the
  repair completion gate's reviewer has to judge whether the observations
  exercise the claimed invariant, so it needs them. On a frozen candidate,
  read-only browser experiments may overlap Wave A.
- **Run the Wave A fresh-context reviews together.** Freeze the candidate, then
  start Pass 1, Pass 2, and (when applicable) Pass 3b together—and start Codex
  and Claude reviews together when used for a standalone or full review. Put
  results into one deduplicated finding list and repair once. A review that
  starts after another review's repairs can make those repairs obsolete.
- **Write the tracked evidence record once.** Keep observations under
  `output/<task>/` as they happen, and write the record AGENTS.md requires once
  from the candidate that survived Wave A/B review (and Conditional Pass 4, if
  triggered). A record committed earlier is rewritten after each merge, repair
  and review.

Do not sit idle on a long wait. Start a review or a CI wait in the background,
then do work that does not change the candidate or share its build output:
review triage, the PR description, or issue linkage. Give background reviewer
commands a time limit of a few times their usual duration so a hung process is
noticed.

Operations through the Ventrilo browser catalog are sequential (AGENTS.md
"Browser execution"); never overlap live browser experiments with each other. Do
not run commands that mutate shared build output (`dist/`, `output/`)
concurrently.

### Carry evidence across turns

For work spanning stages or turns, keep a concise handoff in the existing report
or chat: settled decisions, tested code, working commands, results, evidence
locations and remaining gaps. When the checkout is dirty, identify the relevant
changes; `HEAD` alone does not identify tested code. Keep the candidate commit
plus dirty-diff identity, comparison base, reviewer session/result and running
command IDs in that record. Restate what a later step needs, such as a reviewer
session ID, in the finding list or report so it survives context compaction.
Read long files such as `ARCHITECTURE.md` in bounded chunks and reread only
changed or newly applicable sections. A guide already in context, as AGENTS.md
is, needs no second read.

### Keep working

Keep working until the requested outcome is reached. A turn that ends early on a
question the request already answered waits until the developer next looks.

- Pending CI, a running review and a background job are waits, not stopping
  points. [Merge Ready](../merge-ready/SKILL.md#make-the-required-checks-green)
  names the ways to wait. Do not end a turn with “CI is still running” and an
  offer to check again.
- Errors, timeouts and failing tools are ordinary obstacles. Diagnose them, then
  retry or fix the request. Browser input is the exception: AGENTS.md forbids
  replaying uncertain input or substituting another driver.
- A request such as “take each fix through the workflow” also covers PRs and
  stages that come up later in the session. Do not ask before starting the next
  stage.
- Tell the developer about a blocker when you find it, with what you are doing
  meanwhile, not at the end of the run.

Ask for an authorization [Authority](#authority) does not grant, or for a
product, architecture or scope decision the request and evidence do not settle.
Give the options with a recommendation and continue work that does not depend on
the answer.

If the harness refuses a routine action, through a permission classifier or
missing access, do not retry it unchanged. When the refusal blocks CI, a review
or publication, such as a refused push, tell the developer at once with the
exact command. Collect refusals that block nothing and list them together at the
end.

### Reporting

AGENTS.md: communicate directly — requirement, change, result, remaining limits.
Explain observed failures concretely and distinguish implementation from
verification. Write every report for a reader who has not followed the work: the
developer in chat as much as a teammate on the issue or PR.

- Start with the state and what the reader has to do, for example “PR 123 is
  merge-ready; nothing is needed from you” or “Blocked on one decision,
  described below.”
- Next say what changed in plain words and how it works in a sentence. When
  behavior changed, give one concrete before and after example.
- Then say what was verified and what was not, and name anything you changed
  that was not asked for. Static or build success does not establish runtime
  correctness.
- Use everyday words and full sentences, and explain a necessary technical term.
  Do not use labels made up during the work, such as finding numbers. Keep
  commands, hashes and diagnostics in linked evidence.
- Present a decision as two or three options of a line or two each, with your
  recommendation first.
- Describe the change from the final diff, not from memory, and give its real
  size.
- Check a claim about someone else's state, such as “main is red”, before
  reporting it.
- Say in a line what you are about to do before a long stretch of work, and send
  one report when a job finishes, not a message for each background event or to
  say that nothing changed.

## Stages

The coding workflow is consolidated into [workflow](SKILL.md) (explicitly
invoked after initial implementation) plus focused on-demand verification and
delivery skills:

| Stage                                                                     | When it applies and what it produces                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial implementation                                                    | Follow AGENTS.md "Implementation": state the need, owner, placement, allowed dependencies and what can be removed or reused. Record the expectation in [planning](#planning-the-first-turn).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [workflow](SKILL.md)                                                      | Explicit fresh-context hill-climbing after build: fast scoped **Step 0** (with Size & Complexity Ledger and `pnpm check:hygiene`) + **Step 0.5** early ready-for-review PR push → **Wave A** parallel single-concern reviews (**Pass 1** Simplify/Reuse/Brittleness/Maintainability + **Pass 2** Correctness/Safety/Compatibility/Invariants + conditional **Pass 3b** for `> 500` prod LOC crossing ≥ 2 runtimes; on `> 1,500`-LOC PRs, land Pass 1 edits first before Pass 2 + 3b) → one consolidated repair batch → **Wave B / Pass 3** (Tests, full `pnpm check`, and `pnpm check:hygiene`) → conditional **Pass 4** post-hardening behavior-preserving simplifier (`> 500` total changed lines). Small PRs (`<= 60` prod LOC, no added or modified boundary, not a repair verification) take the Tier-0 fast path straight to `merge-ready`. |
| [test-branch](../test-branch/SKILL.md)                                    | Confirm affected behavior with unit tests and, where authorized, live browser experiments; retain the evidence. Documentation-only changes need `pnpm check:format` and `pnpm check:hygiene`, not a behavior matrix.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| [Codex code review](#codex-code-review) / [Claude review](#claude-review) | Fresh-context read-only review mechanisms used by [workflow](SKILL.md) passes or standalone handoffs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| [merge-ready](../merge-ready/SKILL.md)                                    | Simplification fallback and applicable browser platform review (or reuse from `workflow`), `origin/main` integration, PR and GitHub issue linkage, review threads and green CI (`check`, `cli-smoke`, and `dependency-review` on `pull_request`). Never merges or deploys.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

On-demand supporting skills: [interview-me](../interview-me/SKILL.md) for
settling multiple open product or architecture choices,
[mental-model](../mental-model/SKILL.md) for Before → After system walkthroughs,
[modern-web-guidance](../modern-web-guidance/SKILL.md) for web platform review,
and [post-merge-build](../post-merge-build/SKILL.md) for authorized post-merge
local extension/Worker builds.

## Review browser platform changes

For changed HTML, CSS or browser-side JavaScript (including TypeScript and TSX),
read the project-local
[Modern Web Guidance skill](../modern-web-guidance/SKILL.md). Use
`DISABLE_TELEMETRY=1 npx -y modern-web-guidance@1.0.1` in the skill's CLI
examples. Search for the affected web platform patterns, retrieve the matching
guides, and compare them with the implementation and affected callers. For an
explicitly broad legacy audit use the skill's `legacy-scan` flow and review its
findings against their rubrics.

Evaluate recommendations against [TYPESCRIPT.md](../../../TYPESCRIPT.md), the
extension's [`minimum_chrome_version`](../../../extension/manifest.json) and the
actual constraints of the hosted and embedded monitor surfaces. Prefer native
primitives when they preserve behavior and reduce maintenance. Keep decisions
about compatibility, permissions and host boundaries with their existing owners.

Record the candidate revision and scope, CLI version, guide IDs, supported
findings and what was fixed or retained with its reason. Fix material findings
within the change's scope and rerun affected checks. Record inherited findings
outside scope for follow-up. Document the reason when the pass does not apply or
the concrete blocker if a required command fails. The guide review is part of
the developer workflow. CI continues to run `pnpm check`, `pnpm check:hygiene`,
`cli-smoke`, and `dependency-review`.

## Check production compatibility

Apply the
[production compatibility policy](../../../AGENTS.md#production-compatibility)
when a change touches a shipped contract or adds behavior across independently
updated components.

1. **Plan before editing.** Identify the affected contracts, supported deployed
   versions and intended rollback target. Include still-open Monitor sessions,
   cached MCP catalogs, CLI/Native Messaging clients and persisted formats when
   they matter. Plan the rollout and rollback order. Deploy a compatible Worker
   before an extension that depends on it, and account for clients that update
   or refresh later.
2. **Validate the combinations that can occur.** Exercise the new feature with
   updated peers, existing behavior with older clients against the new Worker,
   and new clients against older peers they can reach during rollout or
   rollback. Check that unsupported features are reported clearly while existing
   operations still work. For storage changes, read existing records after
   upgrade and exercise the rollback target against records written during
   rollout. For migration or binding changes, identify the recovery
   configuration that can deploy with the migrations already applied and the
   bindings needed for recovery. Record deployment verification separately from
   record-level tests. Use focused tests with released artifacts or
   representative fixtures, and authorized live checks where needed.
3. **Review the evidence before handoff.** Record the versions, results, rollout
   and rollback order, and any unverified combinations in the PR. For an agreed
   breaking change, record who is affected, what they lose or must do, and the
   agreed migration and recovery plan. Reviewers check that the evidence covers
   the combinations users can encounter and that any proposed retirement meets
   the production policy.

## Evidence and task artifacts

AGENTS.md's repair completion gate requires a short evidence record in the
existing work document for the area (for example,
[ARCHITECTURE.md](../../../ARCHITECTURE.md), the relevant `docs/` guide, or the
PR description when no dedicated work document exists): invariant/owner/cause,
changed mechanism, independent review, live observations, remaining limits, and
the exact source/build and acceptance-policy revisions verified. Preserve failed
and inconclusive outcomes there.

Keep logs, screenshots, receipts, captured catalogs and eval results under the
gitignored `output/<task>/` directory, not in tracked files. Before finishing a
branch or making it merge-ready, inspect the complete branch diff for transient
artifacts committed earlier in the branch and remove them; the evidence record
summarizes and points to `output/`, it does not embed task media. Publish
reviewer-accessible media through PR attachments, not by committing it, and
never attach real user data, cookies, secrets, or sensitive session screenshots
to public PRs.

## Codex code review

Before handing off an implementation as complete, obtain a distinct read-only
Codex review of defects, regressions, unsafe assumptions, paradigm or mechanism
brittleness (including narrow pre-existing `main` detectors or heuristics
repurposed for a broader user-facing guarantee) and missing coverage. Passing
tests alone do not replace it. Use GPT-6.2 Sol at High effort: pass
`-c 'model="gpt-6.2-sol"'`, `-c 'review_model="gpt-6.2-sol"'` and
`-c 'model_reasoning_effort="high"'` with the scope-specific command.

| Scope                                                                    | Command                                                                                                                                                         |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only staged, unstaged and untracked changes                              | `codex review --uncommitted`                                                                                                                                    |
| Committed branch with a clean worktree (default review prompt)           | `codex review --base <base-ref>`                                                                                                                                |
| Mixed committed/uncommitted work, narrower scope, ledger or custom focus | `codex review -` with instructions on stdin naming the base, included changes, unrelated work to exclude and any specific focus (such as mechanism brittleness) |

Use `codex review -` whenever supplying ledger or validation context or an
explicit focus such as paradigm or heuristic brittleness (`--base` and
`--uncommitted` use Codex's default review prompt without custom instructions).

When running inside Codex with native subagents and the CLI is unusable, launch
a fresh native reviewer with no inherited conversation, the same model and
effort, the checkout path, comparison base, candidate revision and dirty state.
Let it inspect the repository rather than a pasted diff.

When no local transport works, for example in a Claude Code cloud session
without the Codex CLI, use the Codex pull request review. It needs an open PR
and the [authority](#authority) to push and comment. The automatic review that
starts when a PR opens ready (or a draft is marked ready) covers only that early
head and has not been observed to rerun on later pushes. When the candidate is
ready for final review, push the frozen candidate and comment `@codex review` on
the PR to request a review of that head. It answers on the PR with findings or a
receipt naming the reviewed commit; give it about ten minutes, confirm that
commit is the frozen candidate, and treat its findings like any other. A Codex
security review that starts when a PR opens ready or a draft is marked ready is
a separate review and does not replace this one.

Record the reviewed revision and dirty state, and evaluate the findings
holistically rather than taking each comment literally as a point patch.
Generalize across them to categorize the findings:

- **Isolated point fixes:** Apply targeted fixes and rerun affected checks.
- **Symptoms of a deeper issue:** Determine whether a simpler overall
  architecture eliminates the class of problems.
- **Cost-benefit trade-offs:** Weigh complexity, performance, usability and
  maintenance burden against user or business value per the
  [value-vs-burden rule](#developer-workflow) to decide whether to reconsider
  the guarantee or consult the developer.

Verify a repair only when it adds new logic or changes a contract (using
`claude -p --resume <session-id>` with the same read-only
flags—`--permission-mode plan --strict-mcp-config --mcp-config '{"mcpServers":{}}'`—or
targeted `codex review -` naming the repaired lines); skip re-review for local
repairs covered by a test that fails on the old code and for comment, copy, or
test-only edits. When [workflow](SKILL.md) runs, its fresh-context review passes
satisfy this step (and its Tier-0 fast path is exempt from local Wave A/B review
passes); do not duplicate them at handoff. For non-Tier-0 branches and repairs
claiming verification, if a required transport cannot run, report the review as
incomplete with the concrete blocker and treat the branch as not review-ready; a
direct model API call that sees only a pasted diff does not count, and a failed
request (HTTP 401 included) is not a verdict.

## Claude review

Run together with the Codex review, on the same frozen candidate, when the
branch is not clearly small and localized (for example, it spans multiple zones
or the Worker/extension/CLI boundary, introduces or changes a public MCP or CLI
contract, persisted state, wire protocol or schema, auth behavior, or
significant lifecycle, concurrency or cleanup logic, or verifies a repair under
AGENTS.md's completion gate; run when borderline). Confirm current flags with
`claude --help`, then start a read-only, non-interactive review with Opus 5.5 at
High effort, streamed output and stdin closed:

```bash
claude -p --model claude-opus-5-5 --effort high --permission-mode plan \
  --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --verbose --output-format stream-json "<review prompt>" < /dev/null
```

The reviewer must start without this conversation; a subagent that inherits it
is not an independent review. Give reviewers the absolute checkout path,
comparison base, candidate revision, changed paths, the requested behavior, what
validation ran, where the live observations are kept, and the finding lists and
settled decisions as background, not as limits on what to report. For a repair
under AGENTS.md's completion gate, the review is its required independent
review: ask it to challenge example-specific branches (a site, field label,
value or saved coordinate encoded as an exception) and whether the observations
actually exercise the claimed invariant. Stream progress and retain the final
verdict and session ID; a timeout or partial response is not a completed review.

## Return paths

- Return a late finding to the earliest affected stage: [workflow](SKILL.md)
  Pass 1 for an unsettled owner, structural boundary, or guarantee; the
  developer (or [interview-me](../interview-me/SKILL.md)) for an unresolved
  material product choice; or [test-branch](../test-branch/SKILL.md) for an
  evidence gap. Retain settled decisions and unaffected evidence; do not restart
  the whole workflow because a later stage found it.
- If testing exposes a flawed model or ownership boundary, return to
  [workflow](SKILL.md) Pass 1, refactor within scope, settle material decisions
  and refresh affected validation.
- New evidence requiring a material product or architecture choice returns to
  the developer (or [interview-me](../interview-me/SKILL.md)).
- Later production edits, including merge-ready repairs, require refreshed
  evidence for the affected boundaries and targeted repair review under
  [Codex code review](#codex-code-review) / [workflow](SKILL.md); changed
  revisions require renewed verification of affected claims (AGENTS.md).
- Follow [workflow](SKILL.md)'s stability brake when consecutive review passes
  keep surfacing boundary or race defects, fixes add disproportionate
  complexity, or findings expose three or more independent failure modes in a
  heuristic parser, detector or classifier. Preserve the finding list, stop
  layering patches, rethink the overall architecture or cost-benefit trade-off,
  settle decisions and refresh affected evidence before re-entry.

## Planning the first turn

Before substantial implementation, record:

- the user or business value that justifies the change and the smallest useful
  outcome;
- expected size: small, medium or large;
- rough expected production code to be added: tens, low hundreds, high hundreds,
  low thousands or high thousands.

The expectation gives [workflow](SKILL.md) Pass 1 a concrete comparison after
the implementation exists. For a repair, also record the violated invariant, its
owning layer and the observed cause, separating confirmed evidence from
hypotheses (AGENTS.md "Repair completion gate").

## Commands

Complete a coherent set of changes before running broad validation. During
implementation, run the fastest focused check that can catch the current
mistake; run `pnpm check` and `pnpm check:hygiene` at stage boundaries.

| Command                                                               | What it covers                                                                      |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `node --test --experimental-test-isolation=none tests/<path>.test.ts` | One unit test file                                                                  |
| `pnpm test`                                                           | All unit tests in `tests/`                                                          |
| `pnpm test:onboarding`                                                | Build onboarding extension and run onboarding E2E                                   |
| `pnpm typecheck`, `pnpm lint`, `pnpm check:boundaries`                | Types (builds the extension first, 10 `tsconfig` graphs), lint, zone boundaries     |
| `pnpm format` / `pnpm check:format`                                   | Format intentional edits / check formatting                                         |
| `pnpm check`                                                          | Formatting, types, lint, boundaries, unit tests and build; part of CI's `check`     |
| `pnpm check:hygiene`                                                  | Public-repo hygiene scan (secrets, internal IDs, emails, placeholders); CI `check`  |
| `pnpm build:cli` / `node scripts/smoke-npm-package.ts`                | Build and smoke-test `@ventrilo-ai/browser-control` npm package (`cli-smoke` in CI) |
| `pnpm self-host --origin <https-origin>`                              | Generate self-hosted or developer Worker config and matching unpacked extension     |
| `pnpm build:eval`, `pnpm eval:fidelity`, `pnpm eval:capture-paths`    | Eval suites; run only on request, gate nothing                                      |

Observed local timings on warm checkouts (Node 24.13.1, pnpm 10.33.4):
`pnpm typecheck` already runs `pnpm build:extension` first and checks all 10
`tsconfig` graphs (so do not prefix it with `pnpm build:extension &&`), and full
`pnpm check` takes ~75–85s compared to a few seconds for scoped `prettier`,
`eslint`, `pnpm check:hygiene`, owning `tsc`, and affected `node --test` files.
