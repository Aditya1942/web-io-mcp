# Embed @playwright/mcp in-process instead of proxying it as an Upstream

Browser Driving uses Microsoft's `@playwright/mcp`, embedded in this server's process via its `createConnection(config, contextGetter)` export, rather than listed in a project's `.mcp.json` and proxied as an Upstream. Proxying would have needed almost no code, but it would have ignored `MCP_ENABLE_BROWSER`, exposed `browser_run_code_unsafe` (RCE-equivalent, in the always-on core group, with no per-tool config switch), and tied a server-wide Shared Browser to one project's Root. Embedding lets this server own the browser context (Browser Profile location, idle shutdown, serialised calls) and expose only an allowlist of tools.

## Consequences

- `playwright` and `@playwright/mcp` are direct dependencies; `@playwright/mcp` pins a pre-release Playwright, so upgrades mean rebuilding this server.
- A hung browser call shares this server's process (Chromium itself runs as child processes).
