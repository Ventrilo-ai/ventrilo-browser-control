## Summary

- Linked maintainer-approved issue (required for code changes): `#`
- What changed and why:

## Security Surface Check

Check every surface this PR touches (leave unchecked if untouched):

- [ ] Chrome extension (`extension/`, `extension/manifest.json`, permissions,
      capture/masking)
- [ ] Local CLI or Native Messaging (`cli/`, `install.sh`, `install.ps1`)
- [ ] Auth, OAuth, sessions, or WebSocket relay (`src/sign-in/`,
      `src/browser-bridge/`, `src/mcp/`)
- [ ] Dependencies, build scripts, or CI workflows (`package.json`,
      `pnpm-lock.yaml`, `scripts/`, `.github/`)

## Verification

- [ ] `pnpm check` passes locally
- [ ] `pnpm check:hygiene` passes locally
- [ ] Unit tests added/updated in `tests/`
- [ ] Every line reviewed and understood by the author (no unexamined AI output)
- [ ] No secrets, session data, or Monitor screenshots included
