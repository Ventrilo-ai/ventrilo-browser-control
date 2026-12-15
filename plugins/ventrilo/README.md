# Ventrilo Browser Control

Ventrilo lets your AI assistant work in your own Chrome. The assistant reads
pages, clicks, fills in fields, opens and closes tabs and attaches files in the
Chrome profile you connect, using the sites you are already signed in to. You
watch each task, with its screenshots and timeline, in the Ventrilo monitor, and
you can stop a task there at any time.

## What you need

- A Ventrilo account.
- The
  [Ventrilo Chrome extension](https://chromewebstore.google.com/detail/lmpoohfhlmpcnkhajlomnblkdaanncip),
  installed and signed in to that account in each Chrome profile you want to
  use. Without a connected browser the tools report that no browser is online.

## What this plugin contains

- A connector reference to the remote Ventrilo MCP server at
  `https://mcp.ventrilo.ai/mcp`. You sign in to it with OAuth. Its tools
  register a browser task, list your connected browsers and tabs, read a page as
  an image or as text, act on a page, and open the monitor.
- The `browser-identity` skill. It tells the assistant how to register a task,
  keep delegated browser workers separate, report when it needs your help or has
  finished, and attach a file to a webpage.
- The `setup-ventrilo` skill. It opens the monitor so you can finish connecting
  Chrome after installing the plugin.

The plugin has no hooks, commands, agents or local programs, and it installs no
packages. The Chrome extension is installed separately from the Chrome Web
Store.

## What is sent where

- Tool calls go to `https://mcp.ventrilo.ai`, which relays them to your Chrome
  extension over your authenticated connection. Page images and page text come
  back to the assistant the same way.
- Screenshots and files are stored in the Chrome profile that produced them.
  Ventrilo's server keeps account, task and timeline records and relays
  screenshots to the monitor without storing them.
- When the assistant attaches a file from a shell or code sandbox, the skill has
  it run `curl` there to send the file once to a one-time upload link on
  `https://mcp.ventrilo.ai`.
- For accounts that allow analytics, Ventrilo records product usage events such
  as the tool name, the AI app, the outcome and the elapsed time. These events
  never include page content, URLs, typed text, tool arguments or screenshots.
- Task records and stored files expire after 30 days. You can delete a single
  task from its page in the monitor, or all history and files in the monitor's
  settings.

See the [privacy policy](https://ventrilo.ai/privacy-policy) and
[terms of use](https://ventrilo.ai/terms-of-use).

## Layout

Each app that installs from this repository has one folder named
`.<app>-plugin/` holding its manifest. Every app uses the same `skills/` and
`assets/`.

- `.claude-plugin/plugin.json`: the Claude plugin manifest, including the MCP
  server.
- `skills/` and `assets/`: shared by every app.

## License

[Apache License 2.0](LICENSE). The license does not cover the Ventrilo name or
logo.
