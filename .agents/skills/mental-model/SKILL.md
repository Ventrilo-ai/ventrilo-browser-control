---
name: mental-model
description:
  Build or refresh the developer's mental model of a branch, PR stack, or
  proposed change by explaining the encapsulating Before → After shift, tracing
  system touch points and ownership, hosting an interactive premise-challenge
  loop, and optionally executing agreed KISS/encapsulation simplifications with
  a final ELI5 re-sync. Use when the user asks for a mental-model wrap-up,
  high-level system walkthrough of changes, or invokes /mental-model.
---

# Mental Model

Update the developer's personal mental model of how the system works before and
after a change — never dump a file-by-file changelog.

**Completion condition:** After reading the walkthrough, the developer can trace
a request or future edit through the system in their head, knows every real
touch point and owner, understands how the change connects to the broader
system, and can immediately spot anything redundant, leaky, or overbuilt.

Read-only by default. Do not edit code, commit, or push until the developer
authorizes changes in Phase 2/3, following
[WORKFLOW.md authority](../workflow/WORKFLOW.md#authority).

## Phase 1 — Mental Model Shift & Touch-Point Walkthrough (read-only)

1. **Ground in actual code and scope.**
   - For an existing branch or multi-PR stack, inspect the full diff from each
     branch's merge base using
     [branch scope](../workflow/WORKFLOW.md#branch-scope) plus the relevant
     sections of [ARCHITECTURE.md](../../../ARCHITECTURE.md).
   - For a pre-implementation walkthrough ("before we code"), inspect the
     current owners and contracts that will change.
   - Never summarize from memory or commit messages alone; verify every touch
     point against the live source.

2. **Lead with the encapsulating Before → After shift.**
   - Open with 2–4 plain sentences stating **what assumption about the system
     changed** (what the system used to believe or require vs. what is true
     now). If reviewing multiple PRs, state the single overarching theme first,
     then one crisp sentence per PR.

3. **Trace each logical change end-to-end across boundaries.**
   - Organize by **concept and data/control flow** (for example: OAuth consent →
     MCP request → Durable Object/SQLite → wire protocol → Monitor UI, or CLI →
     Native Messaging → extension), never alphabetically by file path.
   - For each flow, state concisely:
     - **Owner / source of truth:** Which module or zone owns the invariant now,
       and whether any `.dependency-cruiser.mjs` / `ARCHITECTURE.md` boundary
       moved.
     - **Exact touch points:** Clickable links to the real schemas, SQLite
       columns, KV payloads, protocol versions, tool signatures, and UI
       components.
     - **Broader system connections:** Rollout/rollback compatibility
       (Worker-before-extension, existing tokens/rows, mixed-version views),
       security/trust boundaries, and what deliberately did **not** change.

4. **Include a "Where To Edit Next Time" encapsulation map.**
   - List 3–6 concrete future changes and the exact file(s) each touches (for
     example: _"Add a new help topic → `src/mcp/help.ts` only"_).
   - Treat sprawl as signal: if modifying one interior concept still requires
     crawling across many files or zones, call that out openly.

5. **Surface 2–4 high-leverage hooks for the developer.**
   - Briefly flag choices worth poking at — legacy compatibility paths that may
     not be needed, required inputs that could be optional, duplicate concepts
     or columns that might collapse into one, or copy/UX nudges.

## Phase 2 — Interactive Annotation & Premise-Challenge Loop

Expect the developer to quote or challenge specific touch points. A clear mental
model walkthrough is often where the best KISS and encapsulation cuts surface.

For every developer question or annotation:

- **Verify in code before answering.** Check callers, tests, storage invariants,
  and rollback behavior — never defend sunk code or hand-wave.
- **Separate hard constraints from accidental complexity.** Explicitly
  distinguish requirements that must hold (auth, anti-spoofing, SQLite
  sentinels, mixed-version safety) from shims, rollups, or indirection that can
  be deleted or unified.
- **Follow the thread.** When one annotation exposes a sibling duplication or
  leaky boundary nearby, name it concisely.

When the developer finishes annotating, recap all settled decisions as a short
**"On-flight plan"** (concrete deletions, unifications, and encapsulation fixes)
and wait for authorization before editing.

## Phase 3 — Optional KISS Execution & Final ELI5 Re-Sync

Run this phase only when the developer authorizes applying the settled changes
(or asks for a broader KISS & encapsulation pass on the same theme).

1. **Bounded audit before broad refactors.** If the cleanup spans multiple
   independent areas or PRs, run focused parallel read-only audits partitioned
   by owner (for example: tool/API surface, backend/storage, UI/protocol) to
   collect high-confidence deletions and encapsulation wins without bloating
   scope.
2. **Apply with strict ownership discipline.** Follow the
   [maintainability rules](../../../AGENTS.md#maintainability) and
   [workflow Pass 1](../workflow/SKILL.md#pass-1-simplification-reuse-brittleness-and-maintainability):
   prefer one canonical owner, remove superseded paths end-to-end (source, docs,
   boundary rules, tests), and keep interior details hidden behind narrow module
   entries.
3. **Verify before claiming done.** Run `pnpm check` and `pnpm check:hygiene`.
   When contracts, auth, persisted state, or wire versions changed, run an
   independent read-only review on the simplification diff to verify no
   rollback, security, or ownership invariant regressed. Distinguish static/unit
   verification from unverified live runtime behavior.
4. **Close with an ELI5 Final Mental Model Re-Sync.** Whenever code changed in
   Phase 3, end with a tight, self-contained **ELI5 Before → After** summary of
   the _final_ state (the simplified end-to-end hops + updated **Where To Edit
   Next Time** encapsulation map) so the developer's mental model matches what
   actually landed — not the pre-cleanup draft.
