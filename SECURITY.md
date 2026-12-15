# Security Policy

## Architecture & Data-Flow Boundary

Ventrilo Browser Control is designed so **your browser stays in your Chrome
profile** and **no persistent screenshot or file bytes are stored in the
cloud**:

![Ventrilo Browser Control security architecture and local trust boundary](docs/security-architecture.png)

### Why `<all_urls>` and `document_start` Are Requested

- **`<all_urls>` + `document_start`:** Enables background synthetic DOM capture
  and input dispatch on tabs you choose to let an agent inspect, without
  attaching `chrome.debugger` (no yellow debugging banner, no focus theft).
- **Private-network SSRF protection (`extension/dom-capture/resources.ts`):**
  Every cross-origin fallback resource fetch from the service worker declares
  `targetAddressSpace: 'public'` and `credentials: 'omit'`, backed by Chrome
  `declarativeNetRequest` session block rules against RFC 1918 / loopback /
  link-local / `.local` destinations.
- **Blocked sites & private handoff:** Domains you block in Monitor Settings →
  Privacy & data are excluded from listing, reading, and input across every
  browser on your account. Incognito tabs are never accessible
  (`"incognito": "not_allowed"`).
- **Local CLI access:** The store extension requires explicit Native Messaging
  approval in each Chrome profile. Unpacked `--local` builds request it at
  install time. The extension enforces cached site exclusions offline. Click
  **Stop** in the tab to pause local control. The
  [Local CLI page](https://mcp.ventrilo.ai/local-cli) lets you resume control or
  revoke optional access.
- **Local transport:** Chrome uses stdin/stdout with
  `ai.ventrilo.browser_control`. The host and CLI authenticate each other using
  HMAC-SHA256 and a secret specific to the Ventrilo home directory. They
  communicate over a Unix socket (`0600`) or a Windows named pipe with a salted,
  home-specific name. This mode opens no TCP ports. Protect your Ventrilo home
  directory from other programs running under your account.
- **Hard extension controls vs. model-level financial guardrails:** The Chrome
  extension mechanically enforces sensitive-field masking (passwords, OTPs, and
  marked payment fields), blocked-domain exclusions, private-network SSRF
  blocks, and `"incognito": "not_allowed"`. Financial transaction and checkout
  refusal is a **model/MCP instruction-level guardrail** (documented in tool
  descriptions and `SKILL.md`) that tells agents to pause and hand back to you
  in Chrome rather than submit purchases or transfers; treat hard browser
  controls (blocked domains and the Monitor **Stop** button) as your primary
  boundary on sensitive financial sites.

## Verifying the Chrome Web Store Extension

For versions with an attested GitHub release ZIP, follow
[VERIFICATION.md](VERIFICATION.md) to check the build provenance and compare the
signed store package with that ZIP.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities, and
**never** attach Monitor screenshots, session cookies, or access keys to any
issue or report.

- **Preferred:** Use GitHub Private Vulnerability Reporting under the **Security
  → Advisories** tab on this repository.
- **Email:** `support@ventrilo.ai` (include reproduction steps, affected
  version, and impact; omit real credentials and personal browsing captures).

We acknowledge valid reports within 2 business days and coordinate fixes and
advisories responsibly. Ventrilo does not currently run a paid bug bounty
program; automated or unverified AI-generated reports are closed without
response.
