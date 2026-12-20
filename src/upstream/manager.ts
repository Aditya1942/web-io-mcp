import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ToolListChangedNotificationSchema,
  type CallToolResult,
  type Tool,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import type { Config, ProjectRoot, UpstreamRef } from "../config.js";
import { SERVER_NAME, SERVER_VERSION } from "../version.js";
import { log } from "../util/logger.js";

/** One MCP server entry from a project's `.mcp.json`. */
export type UpstreamLaunch =
  | { kind: "stdio"; command: string; args: string[]; env: Record<string, string>; cwd: string }
  | { kind: "http"; url: URL; headers: Record<string, string> };

export interface UpstreamSpec {
  /** Server name as written in `.mcp.json`. */
  name: string;
  root: ProjectRoot;
  /** Prefix for exposed tool names, e.g. `my_server`. */
  prefix: string;
  launch: UpstreamLaunch;
}

/** An upstream tool as this server exposes it. */
export interface ProxiedTool {
  /** Exposed name: `<prefix>__<upstream tool name>`. */
  name: string;
  upstreamTool: string;
  upstream: string;
  title?: string;
  description: string;
  /** Pass-through schema: McpServer advertises the upstream JSON Schema verbatim and hands arguments over untouched. */
  inputSchema: z.ZodObject;
  annotations?: ToolAnnotations;
}

export interface UpstreamStatus {
  name: string;
  root: string;
  prefix: string;
  transport: "stdio" | "http";
  connected: boolean;
  tools: string[];
  error?: string;
}

const MAX_TOOL_NAME = 64;
const RETRY_AFTER_MS = 30_000;

/** Expand `${VAR}` and `${VAR:-default}` the way Claude Code does in `.mcp.json`. */
export function expandVars(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => {
    const v = env[name];
    return v !== undefined && v !== "" ? v : (fallback ?? "");
  });
}

export function toolPrefix(name: string): string {
  return name.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "upstream";
}

function stringRecord(value: unknown, what: string): Record<string, string> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${what} must be an object of strings.`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") throw new Error(`${what}.${k} must be a string.`);
    out[k] = expandVars(v);
  }
  return out;
}

/** Parse one `mcpServers` entry into how to reach it. */
export function parseLaunch(entry: unknown, root: ProjectRoot): UpstreamLaunch {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("entry must be an object.");
  const e = entry as Record<string, unknown>;
  const type = typeof e.type === "string" ? e.type : e.url !== undefined ? "http" : "stdio";

  if (type === "stdio") {
    if (typeof e.command !== "string" || !e.command.trim()) throw new Error("stdio entry needs a `command`.");
    if (e.args !== undefined && (!Array.isArray(e.args) || e.args.some((a) => typeof a !== "string"))) {
      throw new Error("`args` must be an array of strings.");
    }
    const cwd = typeof e.cwd === "string" ? path.resolve(root.path, expandVars(e.cwd)) : root.path;
    return {
      kind: "stdio",
      command: expandVars(e.command),
      args: ((e.args as string[] | undefined) ?? []).map((a) => expandVars(a)),
      env: stringRecord(e.env, "env"),
      cwd,
    };
  }
  if (type === "http" || type === "streamable-http") {
    if (typeof e.url !== "string") throw new Error("http entry needs a `url`.");
    let url: URL;
    try {
      url = new URL(expandVars(e.url));
    } catch {
      throw new Error(`invalid url "${e.url}".`);
    }
    return { kind: "http", url, headers: stringRecord(e.headers, "headers") };
  }
  throw new Error(`transport type "${type}" is not supported (use stdio or http).`);
}

function readMcpJson(root: ProjectRoot): Record<string, unknown> {
  const file = path.join(root.path, ".mcp.json");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(`${root.alias} has no .mcp.json`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${root.alias}/.mcp.json is not valid JSON: ${(err as Error).message}`);
  }
  const servers = (parsed as { mcpServers?: unknown })?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    throw new Error(`${root.alias}/.mcp.json has no mcpServers object`);
  }
  return servers as Record<string, unknown>;
}

/**
 * Resolve `MCP_UPSTREAMS` references against the roots' `.mcp.json` files.
 * Bad references are reported in `errors` instead of throwing, so one broken
 * upstream never stops the server.
 */
export function resolveUpstreams(
  refs: UpstreamRef[],
  roots: ProjectRoot[],
): { specs: UpstreamSpec[]; errors: string[] } {
  const specs: UpstreamSpec[] = [];
  const errors: string[] = [];
  const cache = new Map<string, Record<string, unknown> | Error>();
  const serversOf = (root: ProjectRoot) => {
    if (!cache.has(root.alias)) {
      try {
        cache.set(root.alias, readMcpJson(root));
      } catch (err) {
        cache.set(root.alias, err as Error);
      }
    }
    return cache.get(root.alias)!;
  };

  for (const ref of refs) {
    const label = ref.root ? `${ref.root}:${ref.name}` : ref.name;
    let candidates: ProjectRoot[];
    if (ref.root) {
      const root = roots.find((r) => r.alias === ref.root);
      if (!root) {
        errors.push(`${label}: no root with alias "${ref.root}" (roots: ${roots.map((r) => r.alias).join(", ")})`);
        continue;
      }
      candidates = [root];
    } else {
      candidates = roots;
    }

    const found: Array<{ root: ProjectRoot; entry: unknown }> = [];
    const problems: string[] = [];
    for (const root of candidates) {
      const servers = serversOf(root);
      if (servers instanceof Error) {
        problems.push(servers.message);
        continue;
      }
      if (Object.hasOwn(servers, ref.name)) found.push({ root, entry: servers[ref.name] });
    }
    if (found.length === 0) {
      errors.push(`${label}: not found in any .mcp.json${problems.length ? ` (${problems.join("; ")})` : ""}`);
      continue;
    }
    if (found.length > 1) {
      errors.push(`${label}: defined in several roots (${found.map((f) => f.root.alias).join(", ")}); write it as alias:${ref.name}`);
      continue;
    }
    const { root, entry } = found[0]!;
    try {
      specs.push({ name: ref.name, root, prefix: toolPrefix(ref.name), launch: parseLaunch(entry, root) });
    } catch (err) {
      errors.push(`${label}: ${(err as Error).message}`);
    }
  }

  // The same server name in two roots: qualify both prefixes with the root alias.
  const counts = new Map<string, number>();
  for (const s of specs) counts.set(s.prefix, (counts.get(s.prefix) ?? 0) + 1);
  for (const s of specs) {
    if (counts.get(s.prefix)! > 1) s.prefix = toolPrefix(`${s.root.alias}_${s.name}`);
  }
  return { specs, errors };
}

/** Wrap an upstream JSON Schema so McpServer advertises it as-is and passes arguments through. */
export function passThroughSchema(jsonSchema: Tool["inputSchema"]): z.ZodObject {
  const { $schema: _ignored, ...rest } = jsonSchema as Record<string, unknown>;
  return z.looseObject({}).meta({ ...rest, type: "object" });
}

class Upstream {
  client: Client | undefined;
  tools: ProxiedTool[] = [];
  error: string | undefined;
  private connecting: Promise<void> | undefined;
  private lastAttempt = 0;

  constructor(
    readonly spec: UpstreamSpec,
    private readonly timeoutMs: number,
  ) {}

  get connected(): boolean {
    return this.client !== undefined;
  }

  /** Connect (once at a time) and load the tool list. Never throws; failures land in `error`. */
  connect(): Promise<void> {
    this.connecting ??= this.doConnect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** Reconnect in the background if down and the last try was a while ago. */
  maybeRetry(): void {
    if (!this.client && !this.connecting && Date.now() - this.lastAttempt > RETRY_AFTER_MS) void this.connect();
  }

  private makeTransport(): Transport {
    const l = this.spec.launch;
    if (l.kind === "stdio") {
      return new StdioClientTransport({ command: l.command, args: l.args, env: l.env, cwd: l.cwd, stderr: "inherit" });
    }
    return new StreamableHTTPClientTransport(l.url, { requestInit: { headers: l.headers } });
  }

  private async doConnect(): Promise<void> {
    this.lastAttempt = Date.now();
    const client = new Client({ name: SERVER_NAME, version: SERVER_VERSION });
    client.onclose = () => {
      if (this.client === client) {
        this.client = undefined;
        this.error = "connection closed";
        log.warn(`upstream ${this.spec.name} disconnected; it reconnects on next use`);
      }
    };
    client.onerror = (err) => log.debug(`upstream ${this.spec.name} transport error: ${err.message}`);
    try {
      await client.connect(this.makeTransport(), { timeout: this.timeoutMs });
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        void this.refreshTools(client).catch((err) =>
          log.warn(`upstream ${this.spec.name} tool refresh failed: ${(err as Error).message}`),
        );
      });
      await this.refreshTools(client);
      this.client = client;
      this.error = undefined;
      log.info(`upstream ${this.spec.name} connected`, { root: this.spec.root.alias, tools: this.tools.length });
    } catch (err) {
      this.error = (err as Error).message;
      log.warn(`upstream ${this.spec.name} failed to connect: ${this.error}`);
      await client.close().catch(() => {});
    }
  }

  private async refreshTools(client: Client): Promise<void> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: this.timeoutMs });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);

    const proxied: ProxiedTool[] = [];
    for (const t of tools) {
      const name = `${this.spec.prefix}__${t.name}`;
      if (name.length > MAX_TOOL_NAME || !/^[A-Za-z0-9_.-]+$/.test(name)) {
        log.warn(`upstream ${this.spec.name}: skipping tool "${t.name}" (exposed name "${name}" is invalid or over ${MAX_TOOL_NAME} chars)`);
        continue;
      }
      proxied.push({
        name,
        upstreamTool: t.name,
        upstream: this.spec.name,
        title: t.title ?? t.annotations?.title,
        description: `[${this.spec.name}] ${t.description ?? ""}`.trim(),
        inputSchema: passThroughSchema(t.inputSchema),
        annotations: t.annotations,
      });
    }
    this.tools = proxied;
  }

  async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    if (!this.client) await this.connect();
    const client = this.client;
    if (!client) throw new Error(`${this.spec.name} is not connected: ${this.error ?? "unknown error"}`);
    return (await client.callTool({ name: tool, arguments: args }, undefined, {
      signal,
      timeout: this.timeoutMs,
      resetTimeoutOnProgress: true,
    })) as CallToolResult;
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    await c?.close().catch(() => {});
  }
}

/**
 * Long-lived connections to MCP servers defined in the project roots' `.mcp.json`.
 * One instance is shared by every MCP session (stateless HTTP builds a server per
 * request), so upstream processes start once instead of per call.
 */
export class UpstreamManager {
  private readonly upstreams: Upstream[];
  readonly configErrors: string[];

  constructor(config: Pick<Config, "upstreams" | "roots" | "upstreamTimeoutMs">) {
    const { specs, errors } = resolveUpstreams(config.upstreams, config.roots);
    this.configErrors = errors;
    for (const e of errors) log.warn(`upstream config: ${e}`);
    this.upstreams = specs.map((s) => new Upstream(s, config.upstreamTimeoutMs));
  }

  get size(): number {
    return this.upstreams.length;
  }

  /** Connect to every upstream. Failures are logged and retried later; they never throw. */
  async start(): Promise<void> {
    await Promise.all(this.upstreams.map((u) => u.connect()));
  }

  /** Tools from every connected upstream. Kicks a background reconnect for ones that are down. */
  tools(): ProxiedTool[] {
    for (const u of this.upstreams) u.maybeRetry();
    return this.upstreams.flatMap((u) => u.tools);
  }

  async call(tool: ProxiedTool, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    const target = this.upstreams.find((x) => x.spec.name === tool.upstream);
    if (!target) throw new Error(`Unknown upstream ${tool.upstream}.`);
    return target.call(tool.upstreamTool, args, signal);
  }

  status(): UpstreamStatus[] {
    return this.upstreams.map((u) => ({
      name: u.spec.name,
      root: u.spec.root.alias,
      prefix: u.spec.prefix,
      transport: u.spec.launch.kind,
      connected: u.connected,
      tools: u.tools.map((t) => t.name),
      ...(u.error ? { error: u.error } : {}),
    }));
  }

  /** Reconnect one upstream (or all), e.g. after its `.env` or credentials changed. */
  async reconnect(name?: string): Promise<void> {
    const targets = this.upstreams.filter((u) => !name || u.spec.name === name);
    if (name && targets.length === 0) throw new Error(`No upstream named "${name}".`);
    await Promise.all(
      targets.map(async (u) => {
        await u.close();
        await u.connect();
      }),
    );
  }

  async close(): Promise<void> {
    await Promise.all(this.upstreams.map((u) => u.close()));
  }
}
