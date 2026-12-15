---
name: post-merge-build
description:
  After a Ventrilo merge, update the primary checkout, rebuild and copy the
  production and configured developer or self-hosted unpacked Chrome extensions
  to Downloads, and optionally redeploy and verify the configured personal
  Worker.
---

# Post-merge build

Follow [AGENTS.md](../../../AGENTS.md),
[Developer Workers](../../../README.md#developer-workers),
[SELF-HOSTING.md](../../../SELF-HOSTING.md), and
[VERIFICATION.md](../../../VERIFICATION.md). Only an explicit user request to
run this skill authorizes a routine redeploy of the invoking developer's
existing personal or self-hosted Worker (never invoke it autonomously to
deploy). Respect any local-only or target restrictions.

## Update the primary checkout

1. Use the first entry in `git worktree list --porcelain` as the primary
   checkout and keep it on `main`. If another worktree holds `main`, detach it
   at its current commit only if clean and free of in-progress Git operations.
2. Fetch `origin main`, switch the primary checkout to `main` when safe, and
   fast-forward it with `git merge --ff-only origin/main`. Verify it is clean
   and matches `origin/main`. When divergence or edits prevent a safe update,
   build in a clean detached worktree at the fetched commit and report the
   primary checkout's blocker.
3. Read the full source commit from the build checkout. Use the pinned Node and
   pnpm versions and run `pnpm install --frozen-lockfile`.

## Resolve the invoking developer's Worker

Use an explicit personal origin supplied for this run, then the invoking
developer's `VENTRILO_DEVELOPER_ORIGIN` variable or repository-local
`git config --local --get ventrilo.developerOrigin`, and optional output slug
from `VENTRILO_DEVELOPER_NAME` or
`git config --local --get ventrilo.developerName` (defaulting to `self-host`
when unset). If unset, look for an existing self-hosted or developer endpoint in
the invoking developer's configured Ventrilo MCP connection and confirm it
identifies their personal Worker. Resolve conflicting or missing ownership
before deploying. Complete the production extension build and copy even when no
personal target is configured.

## Build and copy the extensions

Run these builds sequentially because both generate Worker assets under
`dist/monitor` and `dist/setup`:

```sh
pnpm build:extension
pnpm self-host --origin "$ventrilo_developer_origin" --out "dist/developer/$ventrilo_developer_name"
```

`pnpm build:extension` produces `dist/extension`. `pnpm self-host` preserves an
existing access key in the output directory unless `--rotate-key` is passed, and
produces `dist/developer/$ventrilo_developer_name/extension` and
`dist/developer/$ventrilo_developer_name/wrangler.json`. If the developer also
maintains a local vars file (for example enabling `FILE_TRANSFER_DIAGNOSTICS`),
pass `--vars-file <path>` so the redeploy preserves it. If requested, also run
`pnpm build:cli` to rebuild `dist/npm/`.

For each successful build, read `version`, `externally_connectable.matches` and
`background.service_worker` from `manifest.json`. Verify the service worker
exists and the match is `https://mcp.ventrilo.ai/*` for production and
`"$ventrilo_developer_origin/*"` for the personal/self-hosted build.

Copy each complete folder to `~/Downloads` as
`Ventrilo Production Extension <version>` or
`Ventrilo <Developer> Dev Extension <version>`, with `manifest.json` at its
root. Reuse a destination only if it matches the build. For a different build at
the same version, append the short source commit and, if needed, a numeric
suffix. Verify each copy against the build.

## Redeploy and verify the personal Worker

Skip this section if the user asked for local builds only or no personal Worker
is configured.

Use the personal build's fresh Worker assets and generated config
(`dist/developer/$ventrilo_developer_name/wrangler.json`). Confirm the Worker
name and target origin match the developer's existing Worker in Cloudflare.
Report the source commit and personal hostname before deploying.

If the Worker runs in Firebase auth mode (`AUTH_MODE` unset or `"firebase"` in
`"$ventrilo_config"`), check its existing secrets before deploying so
`BRIDGE_ROUTING_SECRET` is always present without rotating an existing key
(`AUTH_MODE="access-key"` Workers derive the routing key automatically from
`SELF_HOST_ACCESS_KEY` and skip this step):

- Run
  `pnpm exec wrangler secret list --config "$ventrilo_config" --format json`. If
  the lookup fails for any reason other than a brand-new Worker that does not
  exist yet, stop rather than overwriting secrets.
- If `BRIDGE_ROUTING_SECRET` is already listed, leave it untouched.
- If the Worker exists without `BRIDGE_ROUTING_SECRET`, bind a random 256-bit
  hex secret **before** `wrangler deploy` (never print or log the value):

```sh
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" |
  pnpm exec wrangler secret put BRIDGE_ROUTING_SECRET --config "$ventrilo_config"
```

- If the Worker does not exist yet (first deploy or after teardown), run
  `wrangler deploy` once to create it, run the `wrangler secret put` command
  above, and re-run
  `wrangler deploy --config "$ventrilo_config" --tag "$ventrilo_commit"` so the
  active 100% version retains the commit tag.

If the Worker already uses a Custom Domain managed in Cloudflare, omit `routes`
from a temporary copy beside the generated config so Wrangler resolves `main`
correctly without colliding with the managed domain; otherwise deploy with the
generated config directly:

```sh
ventrilo_commit=$(git rev-parse HEAD)
ventrilo_config="dist/developer/$ventrilo_developer_name/wrangler.json"
pnpm exec wrangler deploy --config "$ventrilo_config" --tag "$ventrilo_commit"
```

Record the version ID from Wrangler. Read the same Worker's active deployment
with `pnpm exec wrangler deployments status --config "$ventrilo_config" --json`
and confirm the new version serves 100%. On the personal hostname check
`GET /health`, the signed-out `/mcp` Bearer challenge (HTTP 401), and the
matching issuer from `/.well-known/oauth-authorization-server`. If deployment
fails, inspect its active version before retrying.

Report the checkout state, source commit, absolute paths to built extension
copies and the personal Worker's hostname, active version and verification
result. Include any failed or incomplete step.
