# Contributing to Ventrilo Browser Control

**Open source to audit, fork, and self-host; strictly gated contributions.**

Ventrilo Browser Control runs an `<all_urls>` Chrome extension, a local Native
Messaging host, and a WebSocket relay into real logged-in browsers. Because that
attack surface is high-value for supply-chain abuse, we prioritize code trust
over open-door pull requests.

## Open Issues Freely

Anyone is welcome to open a GitHub issue or discussion at any time:

- **Bug reports** with clear reproduction steps, OS/Chrome version, and (for
  self-hosted setups) sanitized `GET /health` output
- **Site compatibility reports** or workflow/recipe ideas
- **Feature proposals** and architecture feedback
- **Security vulnerabilities:** report privately via [SECURITY.md](SECURITY.md)
  (never in a public issue)

## Pull Request Policy (Issue-First & Strictly Gated)

- **No unsolicited code PRs:** Open an issue and get explicit maintainer
  agreement from `@Ventrilo-ai/eng` **before** writing code. Unsolicited PRs —
  especially anything touching `extension/`, `cli/`, `src/`, `scripts/`,
  `.github/workflows/`, `install.sh`, `install.ps1`, `package.json`, or
  `pnpm-lock.yaml` — will be **closed without review**.
- **Zero-tolerance AI-slop policy:** Unexamined AI-generated drive-by PRs,
  unrequested refactors, and speculative dependency additions are closed
  immediately. If you used AI assistance on an approved PR, you are still
  responsible for understanding, testing, and explaining every line.
- **Low-risk exceptions:** Small, obviously self-contained documentation typos
  or approved `examples/flows/` recipes are easiest to review, though linking an
  issue is still preferred.
- **Maintainer-only merges & releases:** Only core maintainers
  (`@Ventrilo-ai/eng`) can merge to `main` or publish official Chrome Web Store
  and npm releases. Anyone is free to fork, modify, and self-host under
  [Apache-2.0](LICENSE).

## License Agreement

All approved contributions submitted to this repository are licensed under the
[Apache License 2.0](LICENSE) (Section 5 — Submission of Contributions).

## Local Development & Verification (For Approved PRs & Forks)

```bash
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm check
pnpm check:hygiene
```

`pnpm check` enforces Prettier formatting, strict TypeScript across every zone
(`TYPESCRIPT.md`), zero-warning ESLint (`eslint.config.mjs`), module boundary
rules (`.dependency-cruiser.mjs`), all unit tests (`node:test`), and the
production Worker + extension build.

CI also runs `pnpm test:onboarding` after `pnpm check`. To run it locally,
install Chrome for Testing with
`pnpm exec playwright install --no-shell chromium`. The suite starts with either
the extension or the connector and verifies the first tab read against a local
Worker. It uses disposable profiles and test identities, so no production
credentials are needed.

Read [ARCHITECTURE.md](ARCHITECTURE.md), [TYPESCRIPT.md](TYPESCRIPT.md), and
[EXTENDING.md](EXTENDING.md) before modifying code. Never commit secrets,
cookies, access keys, Monitor screenshots, or real user data.
