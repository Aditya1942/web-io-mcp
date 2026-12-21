import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "./config.js";
import { Sandbox } from "./security/sandbox.js";
import { registerFileTools } from "./tools/files.js";
import { registerPatchTools } from "./tools/patch.js";
import { registerDiagnosticsTools } from "./tools/diagnostics.js";
import { registerSearchTools } from "./tools/search.js";
import { registerGitTools } from "./tools/git.js";
import { registerShellTools } from "./tools/shell.js";
import { registerSkillTools } from "./tools/skills.js";
import { registerNavigationTools } from "./tools/navigation.js";
import { registerTestTools } from "./tools/tests.js";
import { registerCheckpointTools } from "./tools/checkpoints.js";
import { registerAgentStateTools } from "./tools/agent-state.js";
import { registerUpstreamTools } from "./tools/upstream.js";
import { registerBrowserTools } from "./tools/browser.js";
import { registerGeminiTools, spawnerFor } from "./tools/gemini.js";
import type { BrowserManager } from "./browser/manager.js";
import type { UpstreamManager } from "./upstream/manager.js";
import { configureJobLogs } from "./util/jobs.js";

export { SERVER_NAME, SERVER_VERSION } from "./version.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";

function buildInstructions(config: Config, upstreams?: UpstreamManager, browser?: BrowserManager): string {
  const roots = config.roots.map((r) => `- ${r.alias}`).join("\n");
  const caps = [
    config.readOnly ? "read-only (no writes)" : "writes enabled",
    config.allowDelete ? "file deletion enabled" : "file deletion disabled",
    config.enableShell
      ? `shell enabled${config.shellAllowedCommands.length ? ` (allowlist: ${config.shellAllowedCommands.join(", ")})` : ""}`
      : "shell disabled",
  ].join("; ");
  return [
    "Sandboxed access to local code projects.",
    `Project roots (aliases):\n${roots}`,
    "Paths may be absolute, `alias:relative/path`, or relative when a single root is configured.",
    "Start with list_roots, then list_project_skills to load project instructions (AGENTS.md, CLAUDE.md, skills) before editing.",
    "Explore before reading: use repo_map for a project overview and file_outline to see a file's symbols and line ranges, then read_file only the ranges you need.",
    "Track multi-step work with plan_get/plan_set, and record build commands and gotchas with memory_append (search them with memory_read).",
    ...(config.readOnly
      ? []
      : [
          "Before a risky or multi-file refactor, call checkpoint_create; undo with checkpoint_restore (dryRun first) or git_restore for specific paths. Prefer trash_file over delete_file.",
        ]),
    "Prefer edit_file for targeted changes; re-read files before editing so oldText matches exactly.",
    "Batch work: use read_files, and write_files or apply_patch, for several files instead of one call per file.",
    ...(config.enableShell
      ? [
          "A command that outlasts run_command returns a jobId: follow it with job_output. If a call is cut off, check list_jobs before running the command again.",
          "After editing, run diagnostics for type and lint errors instead of reading raw checker output.",
          "Before finishing, verify with run_tests and diagnostics (changedOnly: true). Both return a jobId when slow: call again with that jobId. Use job_log_search to grep a job's full log instead of dumping it.",
        ]
      : []),
    ...(upstreams?.size
      ? [
          `Project MCP servers are proxied here; their tools are named <server>__<tool>: ${upstreams
            .status()
            .map((u) => `${u.prefix}__* (${u.name} from ${u.root})`)
            .join(", ")}. upstream_servers shows their status and reconnects them.`,
        ]
      : []),
    ...(browser
      ? [
          "A shared browser is available through the browser_* tools, for driving and reviewing web apps (local dev servers and deployed sites). Call browser_navigate, then browser_snapshot to get the page's accessibility tree with element refs (action results show only what changed and link the full snapshot to a server-side file you cannot open), and act with browser_click / browser_type / browser_fill_form using those refs. Use browser_take_screenshot to look at the UI, and the browser_verify_* tools for pass/fail checks. The browser is shared by every client, and logins persist between sessions.",
          ...(config.enableGeminiSpawn
            ? [
                "gemini_spawn_chat starts a fresh Gemini conversation with a prompt and returns its reply; use it to hand off a self-contained subtask to a new chat. gemini_read_chat fetches a reply later by URL.",
              ]
            : []),
        ]
      : []),
    `Capabilities: ${caps}${browser ? "; browser enabled" : ""}.`,
  ].join("\n\n");
}

/**
 * Build a fully-configured MCP server. Cheap enough to create per request, which
 * is how the stateless HTTP transport uses it.
 */
export function createMcpServer(config: Config, upstreams?: UpstreamManager, browser?: BrowserManager): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions: buildInstructions(config, upstreams, browser),
    },
  );
  const ctx = { server, config, sandbox: new Sandbox(config) };
  configureJobLogs({ ttlMs: config.jobLogTtlMs });

  registerFileTools(ctx);
  registerPatchTools(ctx);
  registerSearchTools(ctx);
  registerSkillTools(ctx);
  registerGitTools(ctx);
  registerShellTools(ctx);
  registerDiagnosticsTools(ctx);
  registerTestTools(ctx);
  registerNavigationTools(ctx);
  registerCheckpointTools(ctx);
  registerAgentStateTools(ctx);
  if (upstreams?.size) registerUpstreamTools(ctx, upstreams);
  if (browser) registerBrowserTools(ctx, browser);
  if (browser && config.enableGeminiSpawn) registerGeminiTools(ctx, spawnerFor(browser));

  return server;
}
