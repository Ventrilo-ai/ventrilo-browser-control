# Support Policy

## Hosted Service (`mcp.ventrilo.ai`)

- Official support for the hosted Ventrilo Cloud relay and Chrome Web Store
  extension: `support@ventrilo.ai` or https://ventrilo.ai/help.

## Open-Source Local & Self-Hosted Deployments

- **Questions, setup help, and custom flows:** Use **GitHub Discussions**.
- **Reproducible bugs in the extension, CLI, or Worker:** Open a **GitHub
  Issue** using the Bug Report template and attach your sanitized `GET /health`
  output (self-hosted) or `npx @ventrilo-ai/browser-control status` output
  (local).
- **Self-hosting boundary:** Only **Cloudflare Workers** (`AccountBridge` SQLite
  Durable Objects + `OAUTH_KV`) is supported as a self-hosting target. Custom
  non-Cloudflare ports, forks, or reverse proxies are community-supported only.

## Privacy Reminder

Never attach Monitor screenshots, session cookies, `vnt_sk_...` access keys, or
HAR files containing real credentials to GitHub Issues or Discussions.
