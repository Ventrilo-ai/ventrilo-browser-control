# TypeScript guidelines

This is the TypeScript coding standard for this repository. It helps humans and
coding agents make the smallest correct change without inventing architecture or
rediscovering conventions.

Read it with the documents that own the rest:

- [AGENTS.md](./AGENTS.md) owns the working rules and takes precedence over this
  guide.
- [ARCHITECTURE.md](./ARCHITECTURE.md) and `.dependency-cruiser.mjs` own zones,
  public entries and allowed imports.
- `tsconfig.json`, the per-project `tsconfig.json` files and `eslint.config.mjs`
  enforce much of what follows mechanically. This guide covers what they cannot
  check; passing them does not establish compliance.

## How to use this guide

`Must`, `do not` and the [hard requirements](#hard-requirements) are
requirements. `Prefer` is the default; use an exception only when the nearby
text names one or a stronger task-specific constraint applies, and keep the
reason next to the code.

Apply the guide to the requested change and the seam it touches. Do not turn a
focused fix into a repository-wide style migration. Existing code is evidence,
not authority: learn runtime and ownership constraints from nearby code, but do
not copy a local pattern that conflicts with this guide or AGENTS.md.

### Agent workflow

Before editing:

1. Read the task, current diff, callers, owner types, the owning ARCHITECTURE.md
   section and one or two peer implementations in the same zone.
2. Identify the runtime (Worker, extension service worker, content or injected
   page script, offscreen document, monitor page, Node tooling or agent host),
   the trust boundary, the durable-state owner, the public entry and the shipped
   compatibility scope affected by the change.
3. Raise an architectural choice the task did not authorize before coding it
   (see
   [raise architectural choices](#raise-architectural-choices-before-coding)).

While editing:

1. Define or reuse the owner contract before adding implementation detail.
2. Validate once at the real trust boundary and carry the narrowed type inward.
3. Keep control flow linear and side effects visible. Build features from the
   smallest existing primitives that cover the requirement. Give specialized
   policy a clear owner.
4. Delete superseded state, branches, helpers and tests when replacement is part
   of the requested change and the
   [production compatibility policy](AGENTS.md#production-compatibility) allows
   it.

Before handoff, run the [verification](#verification-and-final-diff-audit) steps
and report exactly what ran.

### Task-to-section lookup

| If the change involves                          | Start with                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------ |
| Payloads, records, states, catalogs             | [Types and value construction](#types-and-value-construction)                  |
| JSON, storage, WebSocket, runtime messages, MCP | [Boundaries, validation and results](#boundaries-validation-and-results)       |
| Helpers, parameters, control flow               | [Functions and control flow](#functions-and-control-flow)                      |
| Matching, classifying, inferring intent         | [Decide from contracts, not heuristics](#decide-from-contracts-not-heuristics) |
| Imports, exports, runtime placement             | [Modules and runtime ownership](#modules-and-runtime-ownership)                |
| Service worker, injected scripts, monitor store | [Runtime-specific constraints](#runtime-specific-constraints)                  |
| Comments and logs                               | [Comments and operational signals](#comments-and-operational-signals)          |
| Review or cleanup                               | [Verification and final diff audit](#verification-and-final-diff-audit)        |

### Type-shape decision table

| Need                                       | Default                                                 |
| ------------------------------------------ | ------------------------------------------------------- |
| Exported object shape or capability record | `interface` with `readonly` members, as the code does   |
| Union, alias, mapped or derived type       | `type`                                                  |
| Expected outcome or protocol variants      | Discriminated union                                     |
| Closed family of names                     | String literal union, or a `z.enum` at a parse boundary |
| Closed catalog whose entries own metadata  | One `as const` registry; derive IDs from it             |
| Untrusted serialized value                 | zod schema parse from `unknown`                         |
| Intentional returned absence               | `null`                                                  |
| Omitted parameter or object property       | `undefined` / optional property                         |
| Stable repo-owned concept                  | Named type at its owner                                 |
| One-off obvious local                      | Inference or a shallow inline type                      |

## Hard requirements

- Do not use `any`, unsafe or non-null assertions, `@ts-` directives,
  suppression comments or disabled lint rules (AGENTS.md). ESLint runs with
  `noInlineConfig`; there is no suppression escape hatch.
- Do not cast boundary data into a trusted type. Parse it from `unknown` with
  the owning schema.
- Validate runtime-message, WebSocket and MCP discriminants before reading
  variant payloads.
- Await or return every promise, or intentionally detach it with `void` and
  local rejection handling.
- Do not keep durable state in mutable module variables of the extension service
  worker.
- Do not import across zones except through the public entries ARCHITECTURE.md
  lists and `.dependency-cruiser.mjs` registers.
- Do not import Worker-only code into extension, page or monitor bundles, or
  extension code into the Worker.
- Do not give serialized page functions anything but type imports.
- Do not add compatibility for data, identifiers or protocol versions that never
  shipped.
- Do not hide writes, retries, network calls or cache population in APIs that
  read like pure lookups.
- Do not create parallel literal unions, record types or state fields for the
  same owned concept without a real boundary that can diverge.
- Do not encode a triggering site, field label, value or saved coordinate as an
  exception, or decide by site name rather than capability (AGENTS.md).

## Readability and design

### Explicit beats compressed

Code should read in one pass. Name meaningful transitions and keep branching
visible. Intermediate values are useful when they name a domain step, make a
proof visible or help inspection; do not add variables that merely rename the
next expression. ESLint caps nesting depth at 3 and nested callbacks at 2 and
forbids nested ternaries; restructure rather than compress to satisfy them.

### Prefer deep modules over shallow helpers

A module should hide meaningful complexity behind a small public surface. Keep
coherent, tightly coupled behavior together. Split a file when it contains
distinct ownership or runtime concerns, not to satisfy a size preference.

Do not extract a one-expression helper or one-use file merely to shorten its
caller. A helper earns its name when it hides a rule, invariant, protocol detail
or repeated non-trivial operation.

### Abstractions are earned

Introduce an abstraction for a current need: multiple real callers or
implementations, repeated complex orchestration, a protocol or schema rule that
must have one owner, or lifecycle, normalization or error translation that the
abstraction genuinely hides. Do not add a generic, factory, adapter or wrapper
for imagined reuse. A test is not a second production implementation.

If a dependency already satisfies the expected capability, pass it directly. Do
not wrap it in a local object that forwards the same arguments and result.

### Decide from contracts, not heuristics

Do not infer intent, identity or state from word lists, fuzzy or substring
matching, keyword scoring, magic thresholds or "looks like" checks. Such rules
are wrong at the edges, drift silently and hide the missing fact. Make the
caller state the fact (an exact identifier, a view reference, a schema field),
have the owner of the data supply it, or use a model judgment where judgment is
genuinely required. In browser execution, decide from the page's capability (the
element, frame and editing surface actually present), never from the site.
Deterministic normalization at a stated contract boundary, such as trimming
whitespace before an equality check, is acceptable when a comment names the
contract it serves.

### Simplification starts from invariants

Before simplifying state, write down:

1. the source of truth;
2. valid and impossible states;
3. relationships between fields;
4. the constructor, parser, transaction or owner that enforces them;
5. the shipped compatibility states that must remain readable.

Then collapse the model to the smallest state that expresses the invariant, make
every owning write preserve it, make readers assume it and delete impossible
fallbacks, delete obsolete branches, flags, tests and old nouns, and search for
the retired concepts rather than only renamed symbols. A cleanup is incomplete
if the producer uses the new invariant while readers keep the old fallback.

## Types and value construction

### Precise types, `unknown` at boundaries

Use a precise type when the shape is known. Use `unknown` at an untrusted or
third-party boundary, then validate before use. Exported functions declare their
return types (`explicit-module-boundary-types`).

### Follow the established declaration forms

Exported object shapes and capability records in this repository are mostly
`interface` declarations with `readonly` members; unions, aliases and derived
types use `type`. Follow the owning zone's form for new shapes. Mark members of
shared or exported shapes `readonly` unless mutation is part of the contract. Do
not change a stable construct only to switch syntax.

Use `import type` for type-only imports (`verbatimModuleSyntax`,
`consistent-type-imports`).

### Type values at the definition site

Annotate contract-bearing object literals where they are constructed, so drift
is caught before the value is forwarded or returned. Use ordinary inference for
obvious primitives, direct function results and short local objects that are not
a contract. Prefer a typed declaration over an assertion; use `satisfies` when
narrower literal inference must be preserved, for example in a registry.

### Assertions are a last resort

ESLint rejects unsafe assertions. Before writing `as`, try the direct
expression, fix the owned type if it is wrong, narrow with a cheap runtime
check, or validate with a schema. An assertion is acceptable only when the proof
has already occurred, an external type is weaker than a real runtime invariant,
and it stays at the narrowest boundary with a short comment when the proof is
not obvious. Never assert to construct a DTO, select a union variant, make JSON
trusted or silence an error that reveals missing modeling.

### Constant sets and catalogs

`erasableSyntaxOnly` rules out `enum`. Use a string literal union for a closed
family of names, and a `z.enum` where the value is parsed at a boundary. When
every member owns metadata, use one `as const` registry and derive the
identifier type from it:

```typescript
// Illustrative names, not an existing catalog.
interface ModeDefinition {
  readonly label: string;
  readonly sendsInput: boolean;
}

const MODES = {
  observe: { label: 'Observe', sendsInput: false },
  act: { label: 'Act', sendsInput: true },
} as const satisfies Record<string, ModeDefinition>;

type Mode = keyof typeof MODES;
```

Do not maintain a parallel identifier union, metadata map and classifier for the
same catalog. When layers mean the same constant set, import the owner's type
rather than redeclaring it.

### Prefer named domain variants

Name union members that represent stable domain concepts so they are grep-able.
An inline union is fine for a small local state whose variants have no
independent meaning.

### Reuse owner types without mirroring them

Put a named type at the owner of a stable concept and import it from there. Do
not create a convenience record that mostly copies a repo-owned record or
result. A separate shape is justified when it is a real wire contract,
intentionally omits sensitive data, crosses a serialization or runtime boundary,
or encodes a different invariant. For contracts we own, export the concept
instead of making callers rediscover it with `Pick`, `Omit` or indexed access.

### Optional fields should be rare

Optional properties represent genuinely partial data, not mutually exclusive
outcomes:

```typescript
type LoadResult =
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'loaded'; readonly view: PageView };
```

Avoid `{ view?: PageView; error?: string }`, which admits ambiguous
combinations. Every persisted field, flag and parameter needs a current writer,
reader and purpose.

### Prefer null for explicit absence

Use `null` when absence is an intentional returned or persisted value callers
must reason about. Use `undefined` for an omitted optional parameter or
property. Do not mix them arbitrarily in one API. `exactOptionalPropertyTypes`
is on: a property that may hold `undefined` must say so in its type, and a
conditional spread is justified only when the target excludes explicit
`undefined` or the consumer observes key presence.

### Prefer immutable inputs

Do not mutate inputs unless mutation is the point of the API. Return new values
from transformations.

## Boundaries, validation and results

### Schemas are the default at boundaries

Treat JSON, storage records, R2 metadata, WebSocket frames, `chrome.runtime` and
native messages, MCP tool input and third-party responses as `unknown` until
parsed by the owning zod schema. Use an open-coded guard only for a truly
trivial boundary when it is clearer than a schema. Do not pair `JSON.parse` or
`response.json()` with an assertion.

### Carry validated state in the type system

Validate and normalize once at the actual trust boundary, return a named
narrowed type, and require downstream code to accept it. Revalidate only after
another untrusted boundary or a mutation that can invalidate the proof. Choose
the boundary from the real call graph: an independently callable message
handler, WebSocket endpoint or MCP tool validates its own input even if one
current caller already validated upstream.

### Model message protocols as direct discriminated unions

Define the actual wire variants, including serialized routing fields, as named
variants unioned directly. Do not build a payload map plus mapped types unless
real generic callers need indexed access. Store a response, check its
discriminant, then use variant fields; do not assume the request determines the
response variant unless a validated boundary makes that relationship real.

### Model expected outcomes; translate failures at boundaries

Use discriminated results for expected domain outcomes, pure parsers and
serialized protocol failures, including AGENTS.md's explicit unavailable regions
and per-item `sent`, `not_sent` or `unknown` receipts. Internal orchestration
may throw an owned `Error` subclass to keep a straight-line sequence clear; the
boundary catches and translates it into the declared result. Catch only to clean
up or translate, and preserve the cause (`new Error(message, { cause })`).
Unexpected programmer and infrastructure failures stay distinguishable from
expected outcomes; never convert them into an invented success.

### Async code is explicit about lifecycle

Use `async`/`await` for ordinary control flow. Every promise is awaited,
returned, or detached with `void` and local rejection handling. Use `finally`
when cleanup must run on success and failure.

### Bounded waits and retries

Every readiness loop, reconnect, polling flow or wait needs an explicit attempt
count, deadline or cancellation signal; AGENTS.md requires finite budgets. A
retry repeats the same operation only when it cannot duplicate an effect: never
replay input that may already have been sent, and never retry through another
implementation or driver.

## Functions and control flow

### Prefer object parameters for larger or evolving call shapes

Use positional parameters for a short, obvious operation. Use an object when
arguments form a coherent unit, there are three or more, or a public call shape
is likely to evolve. Name exported or reused parameter shapes.

### Dependency injection belongs at real seams

Inject clocks, storage, network clients and other effects into boundary-facing
or independently tested logic, as a plain typed dependency object. Do not force
injection through every private helper, and do not create an interface that
mirrors a platform binding only for mocking.

### Compose functions, components and classes

Functions and modules are the default. Use a class when independent instances, a
stateful lifecycle with private fields (such as the monitor store or the browser
bridge) or an `Error` subclass is clearer as an object. A closure can handle
private state when it keeps the contract simpler.

Compose behavior by passing the capabilities a consumer needs. Keep branching
for real domain states close to the rule it expresses, and assemble host or
feature variants at their composition boundary. Extend a class when the
specialization can honor the base contract for its callers and the base can stay
independent of the specialization.

### Guard clauses first

Use early returns for disqualifying cases and keep the successful path at the
lowest nesting level. Do not replace a clear two-branch conditional with a
clever expression.

### Prefer explicit dispatch

Use `switch` for a known discriminated union; `switch-exhaustiveness-check` then
proves every variant is handled. Use a handler map only when dispatch is
genuinely dynamic or the map is itself the domain registry.

### Model meaningful states explicitly

Use one union state when branches depend on a domain mode. Avoid boolean
combinations whose valid relationships live only in comments.

### Prefer direct single-item APIs

When resolving one value, call the single-item parser or helper rather than
wrapping it in an array and destructuring one batch result.

### Prefer existing names

Use the established domain name. Add a source or runtime prefix only when
similar values coexist or a cross-context flow would otherwise be ambiguous.

### Do not overuse type-level carving

Use `Pick`, `Omit`, `Extract`, indexed access, conditional types and custom
generics for genuinely generic utilities or unavoidable third-party projections,
not to avoid naming an owned concept. Keep a one-use helper concrete.

## Modules and runtime ownership

### Zones and public entries

Each file belongs to one zone in ARCHITECTURE.md. Inside a zone, import the file
that owns the symbol directly, with its `.ts` extension. Across zones, import
only the zone's listed public entry, and register any new importer or dependency
in `.dependency-cruiser.mjs` in the same change; update ARCHITECTURE.md with it
when a boundary moves. No cycles.

### Export less, but make the export complete

Export the entry points and locally owned types callers need to understand them;
keep helpers private until a real external caller exists. If an exported
function uses a locally defined argument or return type, export that type or
move it to its contract owner. Do not re-export imported domain types; callers
import them from their owner. ESLint forbids `export *`: export a deliberate,
named public surface.

### Named exports

Use named exports. The Worker entry in `src/main.ts` is the platform-required
default export.

### Avoid re-export aliases for moved code

After moving code, update imports to the new owner. Do not keep the old path
alive through a re-export.

### Explicit import targets

Dynamic `import()` takes a literal specifier so boundaries stay inspectable
(ESLint enforces this).

### Place code by runtime and bundler

Before sharing code, identify every bundle that can import it. The Worker, the
extension service worker, content and injected page scripts, the offscreen
document, the monitor page, the agent host and Node tooling have different
globals, permissions and deployment boundaries, and the zones are typechecked as
separate TypeScript projects. When runtimes only need to agree on a protocol,
share the contract through the owning public entry and keep the implementation
at its owner.

### Raise architectural choices before coding

Use the requested outcome and existing constraints to settle routine choices,
including refactors that preserve the agreed contract. Raise a material change
to storage, a schema, a wire or tool contract, ownership, retry or budget
policy, authentication, permissions, bindings or deployment when the task and
existing constraints leave the choice unresolved. Describe the concrete tradeoff
and continue independent work while it is resolved.

### Compatibility follows shipped reality

Follow [production compatibility](AGENTS.md#production-compatibility). At a
shipped boundary, prefer adding optional fields with defined absent behavior.
Accept additive fields where the contract allows them and keep validation of
required fields and discriminants. Handle unsupported variants explicitly and
gate new operations on peer support. Keep any translation at the boundary that
owns the contract and pass the current typed shape inward.

## Runtime-specific constraints

### Extension service workers must be restart-safe

Manifest V3 service workers may terminate between any two awaits. Register
listeners synchronously at module top level. Module variables may hold live
connection or in-flight state that is re-established after a restart; they must
not be the only copy of state that must survive one. Keep durable state with its
owner (extension storage or the Worker) and use alarms rather than long-lived
timers for resumable work.

### Serialized page functions

Functions Chrome injects into pages run without their module closure. They take
only type imports and must receive everything else as serializable arguments.

### Monitor store schema

The monitor's Durable Object SQLite schema is owned by `MonitorStore` in
`src/monitor/store.ts`, which creates versioned tables inside one constructor
transaction. Change it there, keep deployed data readable or state the migration
explicitly, and raise the schema choice before coding it.

## Comments and operational signals

### Comments preserve context the code cannot carry

Comment ownership, runtime and product constraints, surprising compatibility
choices and relevant external references; do not narrate mechanics. Public
contract and runtime-boundary files benefit from a short comment on their role.
Use `/** ... */` for exported APIs and file context and `//` elsewhere. Give
exported unions short docs on how callers interpret their variants.

### Logging reflects operational importance

Use `console.warn` for a recoverable anomaly the operator should see (AGENTS.md
logs unloadable faces and style sheets this way) and `console.error` for a
failure that needs attention. Do not check in routine lifecycle logging or
temporary debug output. Never log credentials, tokens, authorization headers or
page and user content beyond what diagnosis needs.

## Verification and final diff audit

Use the narrowest checks that cover the change, expanding with risk:

```bash
pnpm exec prettier --check <changed-files>
node --test --experimental-test-isolation=none tests/<zone>/<file>.test.ts
pnpm typecheck
pnpm lint
pnpm check:boundaries
git diff --check
```

Run `pnpm check` before handoff (AGENTS.md). If a focused tool reports zero
files, fix the invocation or say it validated nothing.

Before handoff, inspect the complete diff against the target branch:

1. Every changed file belongs to the requested scope.
2. Count the callers of new helpers, adapters, exports and configuration; inline
   one-caller pass-throughs that hide no complexity. Check that every new layer
   or variation pays for its maintenance cost.
3. Search for duplicate constants, record shapes and compatibility rules; keep
   one owner.
4. Validation happens at each independently callable trust boundary and is not
   repeated in trusted downstream code.
5. Each new state field, option and variant has a current runtime purpose and an
   enforcing owner.
6. Stale code, comments, tests and imports from the superseded design are gone.
   Shipped compatibility still required during rollout or rollback has coverage.
7. Tests assert behavior through module contracts, not internal ordering.
8. Async work, waits and retries have explicit bounds and cleanup.
9. Imports follow zone, public-entry and runtime boundaries. Shared primitives
   stay independent of the specializations that consume them.
10. No site-, label-, value- or coordinate-specific branch stands in for a
    contract or capability.
11. Re-read the applicable sections of this guide against the actual diff.
12. Report checks and limitations precisely.

## Prohibited patterns summary

- `any`, unsafe or non-null assertions, `@ts-` directives and suppression
  comments
- unchecked or asserted boundary JSON and messages
- assertions that replace modeling or validation
- optional-field bags for mutually exclusive outcomes
- parallel unions, catalogs, record shapes or status fields with no divergent
  boundary
- speculative generics, wrappers, factories and exported internals
- shallow adapters that forward the same dependency unchanged
- hidden writes, retries or network calls inside lookup APIs
- floating promises, unbounded waits and retries, and replay of uncertain input
- silent substitution, hidden failures and invented success
- cross-zone imports outside public entries, cycles and `export *`
- Worker code in extension bundles, and non-type imports in serialized page
  functions
- mutable service-worker module variables as the only copy of durable state
- default exports without a platform reason
- compatibility paths for unshipped history
- site-, label-, value- or coordinate-specific exceptions
- routine checked-in lifecycle logs and logged secrets
