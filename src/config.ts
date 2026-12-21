import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import dotenv from "dotenv";
import { DEFAULT_REDIRECT_HOSTS } from "./security/oauth.js";

export type TransportMode = "http" | "stdio";

export interface ProjectRoot {
  /** Short alias used in `alias:relative/path` references. */
  alias: string;
  /** Absolute, realpath-resolved directory. */
  path: string;
}

/** An MCP server from a root's `.mcp.json` to proxy: `name` or `alias:name`. */
export interface UpstreamRef {
  root?: string;
  name: string;
}

export interface Config {
  transport: TransportMode;
  host: string;
  port: number;
  authToken: string | undefined;
  noAuth: boolean;
  allowedHosts: string[];
  /** Public https origin. Setting it turns on OAuth for web clients. */
  publicUrl: URL | undefined;
  oauthStorePath: string;
  oauthRedirectHosts: string[];
  roots: ProjectRoot[];
  allowedRoots: string[];
  readOnly: boolean;
  allowDelete: boolean;
  enableShell: boolean;
  /** Longest a call may take to answer. Commands still running then become jobs. */
  callTimeoutMs: number;
  /** When a command is killed if the caller sets no timeout. */
  shellTimeoutMs: number;
  /** Largest timeout a caller may ask for; also the default for background jobs. */
  shellMaxTimeoutMs: number;
  shellAllowedCommands: string[];
  maxFileBytes: number;
  /** Text returned by one read_file or read_files call. */
  maxReadBytes: number;
  /** Command or git output returned by one call. */
  maxOutputBytes: number;
  allowSensitive: boolean;
  denyPatterns: string[];
  /** Project MCP servers (from `.mcp.json`) whose tools this server re-exposes. */
  upstreams: UpstreamRef[];
  /** Longest an upstream request may run (reset by progress notifications). */
  upstreamTimeoutMs: number;
  /** How long a finished job's saved output log is kept on disk. */
  jobLogTtlMs: number;
  /** Register the Playwright browser tools (Browser Driving). */
  enableBrowser: boolean;
  /** Show the browser window instead of running headless. */
  browserHeaded: boolean;
  /** Browser Profile: saved logins and cookies. Always outside every root. */
  browserProfileDir: string;
  /** Close the Shared Browser after this long without a browser call. */
  browserIdleMs: number;
  /** Extra @playwright/mcp capability groups on top of core, tabs and testing. */
  browserCaps: string[];
  /** Google Chrome executable for the Shared Browser; undefined = look in the usual install places. */
  browserChromePath: string | undefined;
  /** Register the Spawned Chat tools (gemini_spawn_chat, gemini_read_chat). Needs the browser. */
  enableGeminiSpawn: boolean;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Optional @playwright/mcp tool groups a user may add with MCP_BROWSER_CAPS. */
export const OPTIONAL_BROWSER_CAPS = ["storage", "devtools", "vision", "network", "pdf"] as const;

export const DEFAULT_DENY_PATTERNS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  ".git/config",
  ".npmrc",
  ".netrc",
  // Secrets and credentials. Matching is case-insensitive. The broad `*secret*`
  // patterns also match directory names (`secrets/prod.yaml`) but never source
  // files (`useSecret.ts`); see BROAD_DENY_PATTERNS in security/sandbox.ts.
  "*secret*",
  "*secrets*",
  "credentials",
  "credentials.json",
  "*.credentials",
  ".aws/credentials",
  "*.keystore",
  "*.jks",
  "service-account*.json",
];

/** Placeholder tokens that must never be accepted as a real secret. */
const PLACEHOLDER_TOKENS = new Set([
  "",
  "change-me",
  "changeme",
  "change-me-to-a-strong-random-token",
  "your-token-here",
  "secret",
  "token",
]);

const MIN_TOKEN_LENGTH = 16;

interface CliFlags {
  transport?: TransportMode;
  port?: number;
  host?: string;
  roots?: string;
  noAuth: boolean;
  envFile?: string;
}

function parseCliFlags(argv: string[]): CliFlags {
  const flags: CliFlags = { noAuth: false };
  const takeValue = (i: number, name: string): string => {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    if (eq !== -1) return arg.slice(eq + 1);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new ConfigError(`Flag ${name} requires a value.`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const name = arg.split("=")[0];
    switch (name) {
      case "--http":
        flags.transport = "http";
        break;
      case "--stdio":
        flags.transport = "stdio";
        break;
      case "--no-auth":
        flags.noAuth = true;
        break;
      case "--port": {
        const v = takeValue(i, name);
        if (!arg.includes("=")) i++;
        flags.port = parsePort(v, "--port");
        break;
      }
      case "--host": {
        flags.host = takeValue(i, name);
        if (!arg.includes("=")) i++;
        break;
      }
      case "--roots": {
        flags.roots = takeValue(i, name);
        if (!arg.includes("=")) i++;
        break;
      }
      case "--env-file": {
        flags.envFile = takeValue(i, name);
        if (!arg.includes("=")) i++;
        break;
      }
      case "--help":
      case "-h":
      case "--browser-login":
        // handled by index.ts
        break;
      default:
        if (arg.startsWith("--")) {
          throw new ConfigError(`Unknown flag: ${arg}. Run with --help for usage.`);
        }
    }
  }
  return flags;
}

function parsePort(value: string, source: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new ConfigError(`Invalid port from ${source}: "${value}" (expected 1-65535).`);
  }
  return n;
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new ConfigError(`${name} must be a positive integer (got "${value}").`);
  }
  return n;
}

function parseBool(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function parsePublicUrl(value: string | undefined): URL | undefined {
  if (!value?.trim()) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ConfigError(`MCP_PUBLIC_URL is not a valid URL (got "${value}").`);
  }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username) {
    throw new ConfigError(`MCP_PUBLIC_URL must be an https origin such as https://mcp.example.com (got "${value}").`);
  }
  return url;
}

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseUpstreams(value: string | undefined): UpstreamRef[] {
  const seen = new Set<string>();
  const refs: UpstreamRef[] = [];
  for (const item of splitList(value)) {
    const colon = item.indexOf(":");
    const ref: UpstreamRef =
      colon === -1 ? { name: item } : { root: item.slice(0, colon).trim(), name: item.slice(colon + 1).trim() };
    if (!ref.name || ref.root === "") {
      throw new ConfigError(`MCP_UPSTREAMS entry "${item}" must be "server" or "alias:server".`);
    }
    const key = `${ref.root ?? ""}:${ref.name}`;
    if (!seen.has(key)) refs.push(ref);
    seen.add(key);
  }
  return refs;
}

function parseBrowserCaps(value: string | undefined): string[] {
  const caps = [...new Set(splitList(value).map((c) => c.toLowerCase()))];
  const allowed: readonly string[] = OPTIONAL_BROWSER_CAPS;
  const bad = caps.filter((c) => !allowed.includes(c));
  if (bad.length) {
    throw new ConfigError(`MCP_BROWSER_CAPS has unknown group(s) ${bad.join(", ")} (allowed: ${allowed.join(", ")}).`);
  }
  return caps;
}

function parseProfileDir(value: string | undefined, roots: ProjectRoot[]): string {
  const dir = path.resolve(expandHome(value?.trim() || "~/.web-io-mcp/browser-profile"));
  // The folder may not exist yet: resolve symlinks on its nearest existing ancestor.
  let existing = dir;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const real = path.join(fs.realpathSync(existing), path.relative(existing, dir));
  for (const root of roots) {
    for (const candidate of [dir, real]) {
      const rel = path.relative(root.path, candidate);
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
        throw new ConfigError(
          `MCP_BROWSER_PROFILE must be outside every root (it holds browser logins); "${candidate}" is inside ${root.alias}.`,
        );
      }
    }
  }
  return dir;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function sanitizeAlias(raw: string): string {
  const alias = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return alias || "root";
}

/**
 * Resolve configured roots into unique, realpath'd directories with unique aliases.
 * Roots that don't exist are rejected so the sandbox never trusts a dangling path.
 */
function buildRoots(entries: Array<{ alias?: string; path: string; source: string }>): ProjectRoot[] {
  const roots: ProjectRoot[] = [];
  const seenPaths = new Set<string>();
  const seenAliases = new Set<string>();

  for (const entry of entries) {
    const expanded = expandHome(entry.path.trim());
    if (!path.isAbsolute(expanded)) {
      throw new ConfigError(
        `Root "${entry.path}" from ${entry.source} must be an absolute path (or start with ~/).`,
      );
    }
    let real: string;
    try {
      real = fs.realpathSync(path.resolve(expanded));
    } catch {
      throw new ConfigError(`Root "${entry.path}" from ${entry.source} does not exist.`);
    }
    if (!fs.statSync(real).isDirectory()) {
      throw new ConfigError(`Root "${entry.path}" from ${entry.source} is not a directory.`);
    }
    if (real === path.parse(real).root) {
      throw new ConfigError(`Refusing to use the filesystem root "${real}" as an allowed root.`);
    }
    if (seenPaths.has(real)) continue;
    seenPaths.add(real);

    let alias = sanitizeAlias(entry.alias ?? path.basename(real));
    if (seenAliases.has(alias)) {
      let n = 2;
      while (seenAliases.has(`${alias}-${n}`)) n++;
      alias = `${alias}-${n}`;
    }
    seenAliases.add(alias);
    roots.push({ alias, path: real });
  }
  return roots;
}

export const USAGE = `web-io-mcp — sandboxed local coding tools over MCP

Usage:
  web-io-mcp [--http | --stdio] [options]

Options:
  --http               Serve Streamable HTTP (default)
  --stdio              Serve over stdio
  --host <host>        HTTP bind host (default 127.0.0.1, env MCP_HOST)
  --port <port>        HTTP port (default 3847, env MCP_PORT)
  --roots <a,b,...>    Comma-separated allowed roots (overrides MCP_ALLOWED_ROOTS)
  --no-auth            Disable bearer auth in HTTP mode (local testing only)
  --env-file <path>    Load environment from a specific .env file
  --browser-login      Open Chrome with the Browser Profile to sign in (e.g. to Google
                       for Spawned Chats), then exit when the window closes
  -h, --help           Show this help

Environment: see .env.example (MCP_AUTH_TOKEN, MCP_ALLOWED_ROOTS, MCP_PROJECTS,
MCP_READ_ONLY, MCP_ALLOW_DELETE, MCP_ENABLE_SHELL, MCP_SHELL_ALLOWLIST,
MCP_ENABLE_BROWSER, MCP_BROWSER_HEADED, ...).
`;

export function loadConfig(argv: string[] = process.argv.slice(2)): Config {
  const flags = parseCliFlags(argv);

  // quiet: dotenv must never print to stdout (breaks the stdio transport).
  dotenv.config({ path: flags.envFile, quiet: true });
  const env = process.env;

  const envTransport = env.MCP_TRANSPORT?.trim().toLowerCase();
  if (envTransport && envTransport !== "http" && envTransport !== "stdio") {
    throw new ConfigError(`MCP_TRANSPORT must be "http" or "stdio" (got "${env.MCP_TRANSPORT}").`);
  }
  const transport: TransportMode = flags.transport ?? (envTransport as TransportMode | undefined) ?? "http";

  const host = flags.host ?? env.MCP_HOST?.trim() ?? "127.0.0.1";
  const port = flags.port ?? (env.MCP_PORT ? parsePort(env.MCP_PORT, "MCP_PORT") : 3847);

  // ---- Roots -------------------------------------------------------------
  const rootEntries: Array<{ alias?: string; path: string; source: string }> = [];
  const rootList = flags.roots !== undefined ? flags.roots : env.MCP_ALLOWED_ROOTS;
  for (const p of splitList(rootList)) {
    rootEntries.push({ path: p, source: flags.roots !== undefined ? "--roots" : "MCP_ALLOWED_ROOTS" });
  }
  if (env.MCP_PROJECTS?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.MCP_PROJECTS);
    } catch (err) {
      throw new ConfigError(`MCP_PROJECTS is not valid JSON: ${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ConfigError('MCP_PROJECTS must be a JSON object like {"alias": "/abs/path"}.');
    }
    for (const [alias, p] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof p !== "string") {
        throw new ConfigError(`MCP_PROJECTS["${alias}"] must be a string path.`);
      }
      rootEntries.push({ alias, path: p, source: `MCP_PROJECTS["${alias}"]` });
    }
  }
  // Aliased projects first so explicit aliases win over basename-derived ones.
  rootEntries.sort((a, b) => Number(b.alias !== undefined) - Number(a.alias !== undefined));
  const roots = buildRoots(rootEntries);
  if (roots.length === 0) {
    throw new ConfigError(
      "No allowed roots configured. Set MCP_ALLOWED_ROOTS=/abs/path/one,/abs/path/two " +
        'and/or MCP_PROJECTS=\'{"myapp":"/abs/path/myapp"}\' in .env, or pass --roots /abs/path.',
    );
  }

  // ---- Auth --------------------------------------------------------------
  const rawToken = env.MCP_AUTH_TOKEN?.trim();
  const authToken = rawToken && !PLACEHOLDER_TOKENS.has(rawToken.toLowerCase()) ? rawToken : undefined;
  if (transport === "http" && !flags.noAuth) {
    if (!authToken) {
      throw new ConfigError(
        "MCP_AUTH_TOKEN is missing or still the placeholder value. Generate one with:\n" +
          "  node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"\n" +
          "and set it in .env, or pass --no-auth for local-only testing.",
      );
    }
    if (authToken.length < MIN_TOKEN_LENGTH) {
      throw new ConfigError(`MCP_AUTH_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters.`);
    }
  }

  // ---- Capabilities -------------------------------------------------------
  const readOnly = parseBool(env.MCP_READ_ONLY);
  const allowSensitive = parseBool(env.MCP_ALLOW_SENSITIVE);
  const shellTimeoutMs = parsePositiveInt(env.MCP_SHELL_TIMEOUT_MS, 600_000, "MCP_SHELL_TIMEOUT_MS");
  const shellMaxTimeoutMs = parsePositiveInt(env.MCP_SHELL_MAX_TIMEOUT_MS, 7_200_000, "MCP_SHELL_MAX_TIMEOUT_MS");

  return {
    transport,
    host,
    port,
    authToken: flags.noAuth ? undefined : authToken,
    noAuth: flags.noAuth,
    allowedHosts: splitList(env.MCP_ALLOWED_HOSTS),
    publicUrl: parsePublicUrl(env.MCP_PUBLIC_URL),
    oauthStorePath: expandHome(env.MCP_OAUTH_STORE?.trim() || "~/.web-io-mcp/oauth.json"),
    oauthRedirectHosts: [...DEFAULT_REDIRECT_HOSTS, ...splitList(env.MCP_OAUTH_REDIRECT_HOSTS)],
    roots,
    allowedRoots: roots.map((r) => r.path),
    readOnly,
    allowDelete: parseBool(env.MCP_ALLOW_DELETE) && !readOnly,
    enableShell: parseBool(env.MCP_ENABLE_SHELL),
    callTimeoutMs: parsePositiveInt(env.MCP_CALL_TIMEOUT_MS, 20_000, "MCP_CALL_TIMEOUT_MS"),
    shellTimeoutMs,
    shellMaxTimeoutMs: Math.max(shellTimeoutMs, shellMaxTimeoutMs),
    shellAllowedCommands: splitList(env.MCP_SHELL_ALLOWLIST),
    maxFileBytes: parsePositiveInt(env.MCP_MAX_FILE_BYTES, 10 * 1024 * 1024, "MCP_MAX_FILE_BYTES"),
    maxReadBytes: parsePositiveInt(env.MCP_MAX_READ_BYTES, 1024 * 1024, "MCP_MAX_READ_BYTES"),
    maxOutputBytes: parsePositiveInt(env.MCP_MAX_OUTPUT_BYTES, 256 * 1024, "MCP_MAX_OUTPUT_BYTES"),
    allowSensitive,
    upstreams: parseUpstreams(env.MCP_UPSTREAMS),
    upstreamTimeoutMs: parsePositiveInt(env.MCP_UPSTREAM_TIMEOUT_MS, 300_000, "MCP_UPSTREAM_TIMEOUT_MS"),
    jobLogTtlMs: parsePositiveInt(env.MCP_JOB_LOG_TTL_MS, 3_600_000, "MCP_JOB_LOG_TTL_MS"),
    enableBrowser: env.MCP_ENABLE_BROWSER?.trim().toLowerCase() !== "false",
    browserHeaded: parseBool(env.MCP_BROWSER_HEADED),
    browserProfileDir: parseProfileDir(env.MCP_BROWSER_PROFILE, roots),
    browserIdleMs: parsePositiveInt(env.MCP_BROWSER_IDLE_MS, 600_000, "MCP_BROWSER_IDLE_MS"),
    browserCaps: parseBrowserCaps(env.MCP_BROWSER_CAPS),
    browserChromePath: env.MCP_BROWSER_CHROME_PATH?.trim() ? expandHome(env.MCP_BROWSER_CHROME_PATH.trim()) : undefined,
    enableGeminiSpawn: env.MCP_ENABLE_GEMINI_SPAWN?.trim().toLowerCase() !== "false",
    denyPatterns: allowSensitive ? [] : [...DEFAULT_DENY_PATTERNS, ...splitList(env.MCP_DENY_PATTERNS)],
  };
}

/** Public, path-free view of server capabilities. */
export function capabilitiesOf(config: Config) {
  return {
    readOnly: config.readOnly,
    allowDelete: config.allowDelete,
    enableShell: config.enableShell,
    shellAllowlist: config.shellAllowedCommands.length > 0,
    maxFileBytes: config.maxFileBytes,
    maxReadBytes: config.maxReadBytes,
    maxOutputBytes: config.maxOutputBytes,
    callTimeoutMs: config.callTimeoutMs,
    shellTimeoutMs: config.shellTimeoutMs,
    shellMaxTimeoutMs: config.shellMaxTimeoutMs,
    sensitiveFilesBlocked: !config.allowSensitive,
    browser: config.enableBrowser,
    geminiSpawn: config.enableBrowser && config.enableGeminiSpawn,
  };
}
