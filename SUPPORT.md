# Support Policy

## Hosted Service (`mcp.ventrilo.ai`)

- Official support for the hosted Ventrilo Cloud relay and Chrome Web Store
  extension: `support@ventrilo.ai` or https://ventrilo.ai/help.

## Open-Source Local & Self-Hosted Deployments

- **Questions, setup help, and custom flows:** Use **GitHub Discussions**.
- **Reproducible bugs.** Use the GitHub Bug Report template. Include your Chrome
  version, OS and sanitized output for your setup.
  - **Local CLI** — `npx -y @ventrilo-ai/browser-control status`
  - **Local MCP** — [server health](http://127.0.0.1:47821/health)
  - **Self-hosted Cloudflare Worker** — `GET /health` on your Worker
- **Self-hosting boundary:** Only **Cloudflare Workers** (`AccountBridge` SQLite
  Durable Objects + `OAUTH_KV`) is supported as a self-hosting target. Custom
  non-Cloudflare ports, forks, or reverse proxies are community-supported only.

## Privacy Reminder

Never post Monitor screenshots, session cookies, access keys, pairing or
approval links, or HAR files containing credentials.
