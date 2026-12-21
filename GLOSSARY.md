# web-io-mcp

A sandboxed MCP server that gives remote and local AI clients controlled access to the user's code projects and, for end-to-end checks, a browser.

## Language

### Projects

**Root**:
A directory the server is allowed to touch, optionally named by an alias.
_Avoid_: Workspace, project folder

**Upstream**:
A project's own MCP server, defined in that project's `.mcp.json`, whose tools this server re-exposes.
_Avoid_: Proxy target, child server

### Browser

**Browser Driving**:
An AI client operating a real browser step by step (navigate, read, click, type, look) to exercise and review a Target App.
_Avoid_: Browser automation (ambiguous with Test Run), scraping

**Test Run**:
Executing a project's existing automated test suite and reporting its results.
_Avoid_: E2E (ambiguous: Browser Driving is also end-to-end)

**Target App**:
A web app the user builds and wants checked: either a local dev server on this machine or the user's own deployed web app.
_Avoid_: Site, website

**Shared Browser**:
The single browser owned by the server and used by every connected client, so all clients see the same tabs and logins.
_Avoid_: Session, per-client browser

**Browser Profile**:
The Shared Browser's saved logins and cookies, kept on disk outside every Root so they outlive the browser closing.
_Avoid_: User data dir, storage state, session

**Spawned Chat**:
A new Gemini conversation started in the Shared Browser on a client's behalf, seeded with a prompt the client supplies, whose reply is returned to that client.
_Avoid_: Session, sub-agent, new session
