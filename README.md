# web-io-mcp

Sandboxed MCP server for local coding tools. It exposes file, search, git, skill, and browser tools over **stdio** or authenticated **Streamable HTTP**, and only inside directories you allow.

Requires Node.js 22+.

## Quick start

```bash
npm install
npm run build
openssl rand -hex 32
cp .env.example .env
```

Put the generated token in `.env` and set the directories the server may touch:

```bash
MCP_AUTH_TOKEN=<paste the openssl output>
MCP_ALLOWED_ROOTS=/path/to/your/project
```

Several roots are comma-separated. Optional aliases live in `MCP_PROJECTS` as a JSON object (`{"app":"/absolute/path"}`). Tool paths can then be absolute, `app:relative/path`, or relative when only one root is configured.

Start the HTTP server:

```bash
npm run start:http
```

- Health: `http://127.0.0.1:3847/health` (no auth)
- MCP: `http://127.0.0.1:3847/mcp`
- Header: `Authorization: Bearer <MCP_AUTH_TOKEN>`

`MCP_AUTH_TOKEN` must be at least 16 characters and must not be a placeholder. HTTP mode refuses to start without one.

## Run on your own domain

Use this to connect a web AI app such as Gemini. Replace `mcp.example.com` with your subdomain.

### First-time setup

1. Finish the [quick start](#quick-start) up to the point where `.env` is filled in.
2. Install the tunnel client: `brew install cloudflared`.
3. Add your root domain at [dash.cloudflare.com](https://dash.cloudflare.com) on the Free plan. Check that every existing DNS record was copied, especially the `MX` and `TXT` records for email.
4. If DNSSEC is on at your registrar, turn it off and wait about a day. Then replace the registrar's nameservers with the two Cloudflare gives you, and wait for the domain to show **Active**.
5. Run the start command below. The first run opens a Cloudflare login; pick your domain. The script creates the tunnel and the subdomain's DNS record for you.

### Start

```bash
./scripts/start-tunnel.sh mcp.example.com
```

Leave the terminal open. The server is reachable only while the script runs and the computer is awake. The startup log should include `"auth":"bearer+oauth"`.

### Check

```bash
curl https://mcp.example.com/health
```

It should return `"status":"ok"`.

### Connect Gemini

1. In the Gemini web app, add a custom app with the URL `https://mcp.example.com/mcp`.
2. Leave the client ID and secret empty; Gemini registers itself.
3. On the page that opens on your subdomain, enter `MCP_AUTH_TOKEN` and choose **Connect**. Approve only connections you just started yourself.

### Stop and update

Press `Ctrl+C` to stop. After changing `.env`, stop and start again. After changing or pulling code, run `npm run build` before starting; the script builds only when `dist/` is missing.

### Troubleshooting

| Problem | Fix |
| --- | --- |
| Browser shows `DNS_PROBE_POSSIBLE` or "can't be reached" | Run `dig +short mcp.example.com @1.1.1.1`. If it prints addresses, your router's DNS is out of date: run `networksetup -setdnsservers Wi-Fi 1.1.1.1 8.8.8.8` and reopen the browser. Undo with `networksetup -setdnsservers Wi-Fi empty` |
| The app says the authentication method is not supported | The server is running without OAuth. Start it with the hostname argument and check the startup log |
| "Request expired" on the approval page | Start the connection again from the AI app |
| Tunnel log shows `Incoming request ended abruptly: context canceled` | The client gave up waiting. Lower `MCP_CALL_TIMEOUT_MS` below the client's timeout and restart |
| `Port already in use` | Another copy is running. Find it with `lsof -nP -iTCP:3847 -sTCP:LISTEN` and stop it |

## Tools

| Tool | What it does |
| --- | --- |
| `list_roots` | Allowed roots (alias, path, git repo) and active capabilities |
| `list_dir` | Indented directory tree (skips `node_modules`, `.git`, `dist`, and similar) |
| `read_file` | UTF-8 file with line numbers; optional `startLine` / `endLine` / `maxBytes`. A binary file returns its size and a notice instead of content. A cut-off read ends with `[truncated] {…}` metadata including `nextStartLine` |
| `read_files` | Read up to 100 files or line ranges in one call (binary files reported per file) |
| `write_file` | Create or overwrite a file. Omitted when `MCP_READ_ONLY=true` |
| `write_files` | Create or overwrite up to 100 files in one call. Omitted when read-only |
| `edit_file` | Exact search/replace. Each `oldText` must match once unless `replaceAll` is set. Omitted when read-only |
| `apply_patch` | Edit, add, move and delete several files in one all-or-nothing call, using the `*** Begin Patch` format. Deletions need `MCP_ALLOW_DELETE=true`. Omitted when read-only |
| `delete_file` | Delete one file (never a directory). Present only when `MCP_ALLOW_DELETE=true` and the server is not read-only |
| `glob_files` | Find files by glob (`*.ts` matches any depth) |
| `file_outline` | Classes, interfaces, functions, methods and exports of one file with `[startLine, endLine]` ranges and one-line signatures, no bodies. TS/JS, Kotlin, Java, Python, Go, Rust |
| `repo_map` | Bounded overview of a root or folder: directory tree, manifests and config files, `package.json` summary, entry points, and the top-level symbols of key files (`maxFiles`, `maxSymbolsPerFile`) |
| `grep_search` | Search contents with ripgrep, or a Node fallback. Always reports `totalMatches` (matching lines) and `matchingFiles`; `filesOnly: true` returns just the files with per-file counts |
| `list_project_skills` | Discover skills (`.agents/skills`, `.claude/skills`, `skills/**/SKILL.md`), Cursor rules, and instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`) |
| `read_project_skill` | Read one skill, rule, or instruction by name or path |
| `read_skill_resource` | Read a file inside that skill directory (`references/`, `scripts/`, …) |
| `git_status` | `git status --short --branch` |
| `git_diff` | Unstaged diff, or staged with `staged: true` |
| `git_log` | Recent commits (`git log --oneline`) |
| `git_show` | One commit with its files and diff |
| `git_blame` | Who last changed each line of a file |
| `git_branch` | List, create, or switch branches. List only when read-only |
| `git_commit` | Commit chosen paths, or what is staged. Never pushes and never adds sensitive files. Omitted when read-only |
| `git_restore` | Discard uncommitted edits to the listed `paths` only (no globs, no root); `staged: true` only unstages. Untracked files are refused (use `trash_file`). Omitted when read-only |
| `checkpoint_create` | Snapshot tracked and untracked (non-ignored, non-sensitive) files into a commit object pinned at `refs/agent-checkpoints/<id>` and indexed in `.git/agent-checkpoints.json`. Leaves the working tree, index, branch and stash untouched. Omitted when read-only |
| `checkpoint_list` | Saved checkpoints: `id`, `label`, `createdAt`, `branch`, changed-file count |
| `checkpoint_restore` | Restore files from a checkpoint (optionally only `paths`). `dryRun: true` returns a diff preview and changes nothing. A real restore first takes an `auto: before restore` checkpoint; files added since the checkpoint are kept and listed. Omitted when read-only |
| `trash_file` | Reversible delete: moves a file or folder to `<root>/.agent-trash/<timestamp>/<path>` and adds `.agent-trash/` to `.git/info/exclude`. Works without `MCP_ALLOW_DELETE`. Omitted when read-only |
| `plan_get` / `plan_set` | Read or replace the working plan in `<root>/.agent/plan.md` (`.agent/` is added to `.git/info/exclude`). `plan_set` is omitted when read-only |
| `memory_read` / `memory_append` | Repo-local notes in `<root>/.agent/memory.md`: build commands, gotchas, discoveries. Append with optional `tags`; search with `query` (all words must match) or `tag`. `memory_append` is omitted when read-only |
| `diagnostics` | Type and lint errors as file, line, and message (tsc, eslint, ruff, mypy, cargo, go vet, Gradle), with `summary: { errorCount, warningCount, byFile }`. `changedOnly: true` checks only git-modified and untracked files. Present only when `MCP_ENABLE_SHELL=true` |
| `run_tests` | Run vitest, jest, pytest, `go test`, cargo or Gradle tests (auto-detected, or set `runner`) and return `{ runner, status, passed, failed, skipped, durationMs, failures: [{ name, file, line, message, stack }] }`. Supports `path`, `filter`, `failedOnly`, and the `jobId` / `waitMs` pattern. Present only when `MCP_ENABLE_SHELL=true` |
| `run_command` | Run a command inside a root. One that outlasts the call continues as a job. This and the job tools are present only when `MCP_ENABLE_SHELL=true` |
| `job_output` | Wait for a job and read its new output |
| `stop_job` | Stop a job and every process it started |
| `list_jobs` | Running and recently finished commands |
| `job_log_search` | Search (literal, or `regex: true`) a running or finished job's full saved log with `contextLines`, or slice it with `headLines` / `tailLines`, capped by `maxBytes` |
| `upstream_servers` | Status of proxied project MCP servers, and reconnecting them. Present only when `MCP_UPSTREAMS` is set; see [Proxy a project's own MCP servers](#proxy-a-projects-own-mcp-servers) |
| `<server>__<tool>` | A tool of a proxied project MCP server |
| `browser_*` | Playwright browser tools for driving and reviewing web apps; see [Browser](#browser). Present unless `MCP_ENABLE_BROWSER=false` |
| `gemini_spawn_chat`, `gemini_read_chat` | Start a new Gemini chat with a prompt and return its reply; see [Spawned Chats](#browser). Present unless `MCP_ENABLE_BROWSER=false` or `MCP_ENABLE_GEMINI_SPAWN=false` |

Sensitive names are unreadable and unwritable by every file, search, git, checkpoint and command tool unless `MCP_ALLOW_SENSITIVE=true`. Matching is case-insensitive. The built-in list is `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*` (and other SSH keys), `.git/config`, `.npmrc`, `.netrc`, `credentials`, `credentials.json`, `*.credentials`, `.aws/credentials`, `*.keystore`, `*.jks`, `service-account*.json`, plus `*secret*` / `*secrets*`, which apply to config and data files and to files inside a `secrets` folder, but not to source files such as `useSecret.ts`. Add more with `MCP_DENY_PATTERNS`. `list_dir` shows a denied file's name only, marked `[sensitive: access denied]`. Writes inside `.git/` are always refused, and every git call runs with `safe.bareRepository=explicit` and `core.fsmonitor=false`, so files a client writes cannot make git run code.

### Suggested agent workflow

The server's instructions tell clients to:

1. Explore with `repo_map` and `file_outline` before reading large files, then `read_file` only the needed line ranges.
2. Call `checkpoint_create` before a risky multi-file refactor, and undo with `checkpoint_restore` (dry run first) or `git_restore`.
3. Keep a plan in `plan_set` and record durable findings with `memory_append`.
4. Finish only after `run_tests` and `diagnostics` with `changedOnly: true` pass.

### Long-running commands

MCP clients and proxies drop calls that stay silent too long, so no call waits longer than `MCP_CALL_TIMEOUT_MS`. A command still running by then returns a `jobId`, and the client calls `job_output` until `status` is no longer `running`. Pass `waitMs: 0` to start a dev server and return at once.

Jobs survive a dropped connection but not a server restart. The server keeps the last 8 million characters of output per job in memory, and the 20 most recent finished jobs. A finished command's output keeps a short head and the tail, with `outputTruncation` metadata when cut.

Every job's full stdout and stderr is also written to a private log file (mode 0600, up to 64 MiB) under the system temp folder, in a folder per server process. Use `job_log_search` to grep or slice it instead of paging through `job_output`. Logs are deleted `MCP_JOB_LOG_TTL_MS` after the job ends; folders left by exited server processes are swept later. Timeouts and `stop_job` signal the whole process group (SIGTERM, then SIGKILL after 2 s), so dev servers, watchers and Gradle children do not outlive the job.

### Tests

`run_tests` walks up from `path` to the root and uses the nearest project: vitest (`vitest.config.*` or a vitest dependency), jest, pytest (`pytest.ini`, `conftest.py`, `[tool.pytest…]`), `go.mod`, `Cargo.toml`, or Gradle (`gradlew`, `build.gradle*`). It uses project-local binaries (`node_modules/.bin`, `.venv/bin/pytest`, `./gradlew`) and never runs through a shell. vitest and jest report through their JSON reporters; Gradle results come from JUnit XML when available. `failedOnly: true` reruns the failures remembered from the previous run of that project. `.agent/` and `.agent-trash/` are excluded from runs.

### Diagnostics

`diagnostics` looks for a checker's config file (such as `tsconfig.json` or `gradlew`) at `path` and then in each parent folder up to the root, and runs the first checker it finds. Set `checker` to choose another.

For Gradle it runs `compileDebugKotlin` in the module that contains `path`. A module with product flavors needs its own task, for example `gradleTask: "compileStagingDebugKotlin"`.

## Browser

The server embeds Microsoft's [Playwright MCP](https://github.com/microsoft/playwright-mcp) so an AI client can drive a real browser: open your local dev server or your deployed app, read the page, click, type, and look at screenshots. See [ADR 0001](docs/adr/0001-embed-playwright-mcp-in-process.md) for why it is embedded rather than proxied.

The browser is your installed Google Chrome, started by the server and attached over CDP (see [ADR 0003](docs/adr/0003-shared-browser-runs-real-chrome.md)); set `MCP_BROWSER_CHROME_PATH` if it is somewhere unusual. Without Chrome the server falls back to Playwright's bundled Chromium. Install that once (about 280 MB, cached in `~/Library/Caches/ms-playwright` on macOS):

```bash
npx playwright install chromium
```

Without it the server still starts; the first browser call answers with that command.

**Tools.** The names are Playwright's own: `browser_navigate`, `browser_snapshot` (accessibility tree with element refs such as `ref=e5`), `browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_hover`, `browser_drag`, `browser_press_key`, `browser_wait_for`, `browser_take_screenshot`, `browser_evaluate`, `browser_console_messages`, `browser_network_requests`, `browser_handle_dialog`, `browser_resize`, `browser_tabs`, `browser_close`, and the test checks `browser_verify_element_visible`, `browser_verify_text_visible`, `browser_verify_list_visible`, `browser_verify_value`, `browser_generate_locator`. `MCP_BROWSER_CAPS` adds more groups (`storage`, `devtools`, `vision`, `network`, `pdf`). `browser_run_code_unsafe` is never exposed.

**One shared browser.** Every connected client uses the same browser, tabs, and logins. Calls run one at a time. The browser starts on the first browser call and closes after `MCP_BROWSER_IDLE_MS` (10 minutes) without one; open tabs are lost, logins are not.

**Logging in to your app.** Logins and cookies live in the browser profile (`MCP_BROWSER_PROFILE`, default `~/.web-io-mcp/browser-profile`, always outside the roots). To sign in once, stop the server and run `web-io-mcp --browser-login` (from a checkout: `npm start -- --browser-login`). It opens plain Chrome with the profile and nothing automated attached; sign in, then quit Chrome (Cmd+Q). Google refuses sign-in in an automated browser, so use this for Google accounts. Only one browser can use the profile at a time.

**Spawned Chats (Gemini).** `gemini_spawn_chat` starts a new conversation at gemini.google.com in the shared browser, sends a prompt, waits for the reply (default 5 minutes, max 15) and returns it as markdown with the chat URL. The tab is closed afterwards. `gemini_read_chat` reads a chat's latest reply by URL, e.g. after a timeout. It uses the signed-in account's default model. At most 20 run at once, and they do not block other browser calls while waiting. The reply is captured from Gemini's Copy button inside the page, so your clipboard is never touched. Needs Google Chrome and a Google sign-in (`--browser-login`, above). Turn off with `MCP_ENABLE_GEMINI_SPAWN=false`.

**Files.** Screenshots come back to the client as images. A `filename` argument (screenshots, snapshots, logs) saves a copy and must be inside a root; it is refused when `MCP_READ_ONLY=true`. Without one, output goes to a temporary folder that is deleted on shutdown, as do downloads. Upload and drop `paths` must be existing, non-sensitive files inside a root. `file:` URLs are blocked.

**Network access is not restricted.** The browser reaches any address a normal browser can, including `localhost`, your LAN, and cloud metadata endpoints, and acts with the profile's logins. Anyone who can call this server can do the same, so through a tunnel treat browser access like shell access. `MCP_READ_ONLY` does not limit what the browser clicks: an AI can change data in a deployed app. Set `MCP_ENABLE_BROWSER=false` to turn it off. See [ADR 0002](docs/adr/0002-unrestricted-browser-network-access.md).

## Proxy a project's own MCP servers

A project can define its own MCP servers in `.mcp.json` at its root (the file Claude Code reads). This server can start them and re-expose their tools, so a web AI that reaches only this server can use them too. For example, `my-server` in a project:

```bash
MCP_PROJECTS='{"app":"/path/to/my-project"}'
MCP_UPSTREAMS=my-server
```

Keep the single quotes around the JSON.

- `MCP_UPSTREAMS` is a comma-separated list of server names from the roots' `.mcp.json`. Write `alias:name` when two roots define the same name.
- Each tool appears as `<server>__<tool>` with its original schema, e.g. `my_server__list_items`. Non-alphanumeric characters in the server name become `_`.
- Stdio servers run with the project root as their working directory, so they find the project's own `.env` and files. `${VAR}` and `${VAR:-default}` in `command`, `args`, `env`, `url` and `headers` are expanded from this server's environment. `type: "http"` entries are supported too; `sse` is not.
- The servers start once, when this server starts, and are shared by every client. One that fails or exits is retried on its next use.
- `upstream_servers` shows each server's status, tools and last error. Call it with `reconnect: "my-server"` (or `"all"`) after the server's credentials or Environment change.
- `MCP_UPSTREAM_TIMEOUT_MS` (default 300000) limits one upstream request. Progress notifications reset it.

Only list servers you trust: this server runs the command in `.mcp.json` even when `MCP_ENABLE_SHELL` is off, and `MCP_READ_ONLY` does not limit what upstream tools do.

## Security flags

| Variable | Default | Effect |
| --- | --- | --- |
| `MCP_READ_ONLY` | `false` | When `true`, tools that change files, commits or checkpoints are not registered, and `git_branch` only lists. Commands still run if `MCP_ENABLE_SHELL=true` (`run_command`, `run_tests`, `diagnostics`), and a command can write files |
| `MCP_ALLOW_DELETE` | `false` | When `true` (and not read-only), registers `delete_file` for a single file |
| `MCP_ENABLE_SHELL` | `false` | When `true`, registers `run_command`, the job tools, `diagnostics`, and `run_tests`. Also lets repository git hooks run; otherwise they are skipped |
| `MCP_SHELL_ALLOWLIST` | empty | Comma-separated command prefixes (`git`, `npm test`). Empty means `/bin/sh` (pipes work). A non-empty list spawns the command directly: no pipes, redirects, or chaining |
| `MCP_ALLOW_SENSITIVE` | `false` | When `true`, the sensitive-file deny list is disabled |
| `MCP_AUTH_TOKEN` | required for HTTP | Bearer token. Also accepted as `X-API-Key` |
| `MCP_ALLOWED_ROOTS` | required | Comma-separated absolute directories (or `~/...`) |
| `MCP_CALL_TIMEOUT_MS` | `20000` | Longest a command, search, or git call may take to answer. Keep it below the client's own timeout |
| `MCP_SHELL_TIMEOUT_MS` | `600000` | When a command is killed by default (10 min) |
| `MCP_SHELL_MAX_TIMEOUT_MS` | `7200000` | Largest `timeoutMs` a caller may set, and the default for `waitMs: 0` (2 h) |
| `MCP_MAX_FILE_BYTES` | `10485760` | Largest file written or edited (10 MiB) |
| `MCP_MAX_READ_BYTES` | `1048576` | Most text returned by one read call (1 MiB). Longer files continue from the reported `startLine` |
| `MCP_MAX_OUTPUT_BYTES` | `262144` | Most command or git output returned by one call (256 KiB) |
| `MCP_DENY_PATTERNS` | empty | Extra comma-separated deny globs, added to the built-in sensitive-file list |
| `MCP_JOB_LOG_TTL_MS` | `3600000` | How long a finished job's saved log is kept for `job_log_search` (1 h) |
| `MCP_ALLOWED_HOSTS` | empty | Host-header allowlist. Set this when a tunnel forwards a public `Host` |
| `MCP_PUBLIC_URL` | empty | Public https origin (`https://mcp.example.com`). Turns on OAuth. `start-tunnel.sh <hostname>` sets it for you |
| `MCP_OAUTH_REDIRECT_HOSTS` | empty | Extra hosts OAuth may return to, besides Gemini, Claude, and ChatGPT |
| `MCP_OAUTH_STORE` | `~/.web-io-mcp/oauth.json` | Registered OAuth clients and hashed tokens. Keep it outside the allowed roots |
| `MCP_ENABLE_BROWSER` | `true` | When `false`, no `browser_*` tool is registered. The browser has unrestricted network access; see [Browser](#browser) |
| `MCP_BROWSER_HEADED` | `false` | Show the browser window, e.g. to log in once |
| `MCP_BROWSER_PROFILE` | `~/.web-io-mcp/browser-profile` | Saved browser logins and cookies. Must be outside every root |
| `MCP_BROWSER_IDLE_MS` | `600000` | Close the browser after this long without a browser call (10 min) |
| `MCP_BROWSER_CAPS` | empty | Extra Playwright tool groups: `storage`, `devtools`, `vision`, `network`, `pdf` |
| `MCP_BROWSER_CHROME_PATH` | auto | Google Chrome executable. Found in the usual install places when unset; without Chrome, bundled Chromium is used |
| `MCP_ENABLE_GEMINI_SPAWN` | `true` | When `false`, `gemini_spawn_chat` and `gemini_read_chat` are not registered |
| `MCP_HOST` / `MCP_PORT` | `127.0.0.1` / `3847` | HTTP bind address. Keep the host on loopback and publish it with a tunnel |

## Expose over HTTPS

Clients that can send a fixed header call:

- URL: `https://<your-tunnel>/mcp`
- Header: `Authorization: Bearer <MCP_AUTH_TOKEN>`

The server stays on `127.0.0.1`. The tunnel is the only public hop.

### Gemini and other OAuth clients

Gemini accepts only OAuth, which needs a stable hostname. Follow [Run on your own domain](#run-on-your-own-domain).

Access tokens last one hour and refresh on their own; a connection unused for 90 days must be approved again. Changing `MCP_AUTH_TOKEN` disconnects every OAuth client.

### Cloudflare Tunnel

Quick Tunnel (prints a `https://<random>.trycloudflare.com` URL; use that host in the endpoint above):

```bash
chmod +x scripts/start-tunnel.sh   # already executable in git
./scripts/start-tunnel.sh
```

The script loads `.env`, builds if `dist/` is missing, starts the HTTP server, and opens `cloudflared tunnel --url http://127.0.0.1:$MCP_PORT`. Stopping it stops the server. If `cloudflared` is missing it prints `brew install cloudflared` and exits.

Named tunnel (stable hostname on your own domain, which must be active in your Cloudflare account):

```bash
./scripts/start-tunnel.sh mcp.example.com
```

The first run opens a Cloudflare login, creates the `web-io` tunnel, and adds the DNS record. Later runs reuse them. The endpoint is `https://mcp.example.com/mcp`. If `MCP_ALLOWED_HOSTS` is set, add the hostname to it.

To set it up by hand instead, for example to run it as a service:

```bash
cloudflared tunnel login
cloudflared tunnel create web-io
cloudflared tunnel route dns web-io mcp.example.com
```

Ingress in `~/.cloudflared/config.yml`:

```yaml
tunnel: web-io
credentials-file: ~/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: mcp.example.com
    service: http://127.0.0.1:3847
  - service: http_status:404
```

If clients need OAuth, set `MCP_PUBLIC_URL=https://mcp.example.com` in `.env`. Run `npm run start:http` (or the launchd agent below), then `cloudflared tunnel run web-io`. The endpoint is `https://mcp.example.com/mcp`.

### Tailscale Funnel

With the HTTP server already listening:

```bash
tailscale funnel 3847
```

Use the HTTPS URL Tailscale prints, with the `/mcp` path: `https://<machine>.<tailnet>.ts.net/mcp`, and the same bearer header.

## Connect locally via stdio

Stdio does not use the bearer token. The client starts the process; stdout is JSON-RPC only.

Build first (`npm run build`), then point the client at `dist/index.js --stdio`.

### Cursor

`~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "web-io": {
      "command": "node",
      "args": [
        "/path/to/web-io-mcp/dist/index.js",
        "--stdio"
      ],
      "env": {
        "MCP_ALLOWED_ROOTS": "/path/to/your/project"
      }
    }
  }
}
```

### Claude Desktop

The same `mcpServers` entry goes in `~/Library/Application Support/Claude/claude_desktop_config.json`.

### T3 Code

Add an MCP server named `web-io` with:

- command: `node`
- args: `/path/to/web-io-mcp/dist/index.js`, `--stdio`
- env: `MCP_ALLOWED_ROOTS=/path/to/your/project`

To use the HTTPS tunnel instead, set the server URL to `https://<your-tunnel>/mcp` and the header `Authorization` to `Bearer <MCP_AUTH_TOKEN>`.

## Run at login (macOS)

`scripts/com.example.web-io-mcp.plist.example` is a launchd agent. It runs `dist/index.js --http` with the repo as the working directory, so `.env` is loaded. Replace the node path with `which node` (launchd does not see nvm), copy the file to `~/Library/LaunchAgents/com.example.web-io-mcp.plist`, then:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.web-io-mcp.plist
```

## Development

```bash
npm run dev          # tsx, uses .env and CLI flags (--http, --stdio, --help)
npm run typecheck
npm test
npm run build
```
