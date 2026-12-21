import fs from "node:fs";
import { DEFAULT_DENY_PATTERNS, type Config, type ProjectRoot } from "../src/config.js";
import { DEFAULT_REDIRECT_HOSTS } from "../src/security/oauth.js";

/** Build a Config for tests. Root paths are realpath'd so symlink checks match the sandbox. */
export function makeConfig(rootPaths: ProjectRoot[], overrides: Partial<Config> = {}): Config {
  const roots = rootPaths.map((root) => ({
    alias: root.alias,
    path: fs.realpathSync(root.path),
  }));
  return {
    transport: "stdio",
    host: "127.0.0.1",
    port: 0,
    authToken: "test-token-0123456789abcdef",
    noAuth: false,
    allowedHosts: [],
    publicUrl: undefined,
    oauthStorePath: "/nonexistent/oauth.json",
    oauthRedirectHosts: [...DEFAULT_REDIRECT_HOSTS],
    roots,
    allowedRoots: roots.map((root) => root.path),
    readOnly: false,
    allowDelete: false,
    enableShell: false,
    callTimeoutMs: 20_000,
    shellTimeoutMs: 600_000,
    shellMaxTimeoutMs: 7_200_000,
    shellAllowedCommands: [],
    maxFileBytes: 10 * 1024 * 1024,
    maxReadBytes: 1024 * 1024,
    maxOutputBytes: 256 * 1024,
    allowSensitive: false,
    denyPatterns: [...DEFAULT_DENY_PATTERNS],
    upstreams: [],
    upstreamTimeoutMs: 300_000,
    jobLogTtlMs: 3_600_000,
    enableBrowser: false,
    browserHeaded: false,
    browserProfileDir: "/nonexistent/browser-profile",
    browserIdleMs: 600_000,
    browserCaps: [],
    browserChromePath: undefined,
    enableGeminiSpawn: false,
    ...overrides,
  };
}
