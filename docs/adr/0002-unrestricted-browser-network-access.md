# The Shared Browser has unrestricted network access

Although every file, git and shell tool is confined to Roots, the Shared Browser may reach any origin, like a normal browser, including `localhost`, private LAN ranges and cloud metadata addresses. This is deliberate: Browser Driving targets both local dev servers and the user's own deployed Target Apps, and an origin allowlist was judged more friction than it was worth. Do not "fix" this by adding a default allowlist without revisiting the decision.

## Consequences

- Browser tools are on by default, so any client that authenticates (including through the public tunnel) can make requests from this machine's network position and act with the Browser Profile's logins.
- `MCP_READ_ONLY` does not limit the browser: clicking in a deployed Target App can change real data.
