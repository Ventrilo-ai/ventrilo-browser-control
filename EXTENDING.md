# Extending Ventrilo Browser Control (Custom Tools & Flows)

Ventrilo Browser Control is designed to be modded and extended right where your
authenticated browser sessions live.

## Two Ways to Extend

### 1. Author a Reusable Site Flow (`examples/flows/` or `SKILL.md`)

A flow is a concise, read/draft-safe prompt recipe that composes Ventrilo's
existing primitives (`tabs`, `open_link`, `see_page`, `run_steps`, `close_tabs`)
for a recurring authenticated workflow. See the 5 starter flows in
[examples/flows/](examples/flows/).

### 2. Add a Custom In-Browser Tool (<50 Lines)

To add a brand-new typed action from CLI / MCP down to the extension:

1. **Define and export the input schema** in `src/browser-bridge/contracts.ts`
   and re-export it from `src/browser-bridge/index.ts` (cross-zone imports must
   go through each zone's public entry):
   ```ts
   export const extractTableInputSchema = z.strictObject({
     tab: z.int().nonnegative(),
     selector: z.string().min(1).max(200),
   });
   ```
2. **Implement and export the guarded DOM operation** in
   `extension/dom-capture/` (exported from `extension/dom-capture/index.ts`,
   checking `excludedPage(url)` before reading or acting on the target tab).
3. **Wire the action through the execution boundary:**
   - **Local Zero-Auth CLI:** `extension/native-bridge.ts`
     (`nativeActionSchema`) + `extension/service-worker.ts`
     (`executeNativeAction`) + `cli/`
   - **Remote MCP + Monitor replay:** `src/browser-bridge/server.ts`,
     `src/mcp/browser-operations.ts`, `src/main.ts`, and `src/mcp/index.ts`
     (register tab tools with `inputSchema: tabTool(schema.extend(tabInput))`,
     using `safeExtend` for refined schemas)
4. **Add a unit test** in `tests/` and run `pnpm check` to verify strict types,
   ESLint, and `.dependency-cruiser.mjs` zone boundaries.

## Safety Guidelines for Custom Flows & Tools

- Always honor `excludedPage(url)` and `isPrivateEntry(tabId)`.
- Never exfiltrate raw credentials, cookies, or tokens into tool outputs.
- Keep flows read/draft-safe by default; pause and hand back to the human in
  Chrome before irreversible actions (purchases, transfers, destructive
  deletes).
