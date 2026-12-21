import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.js";
import { passThroughSchema, type ProxiedTool } from "../upstream/manager.js";
import { SERVER_NAME, SERVER_VERSION } from "../version.js";
import { log } from "../util/logger.js";

/** The parts of a Playwright BrowserContext this manager uses. */
export interface BrowserContextLike {
  close(): Promise<void>;
  once(event: "close", listener: () => void): void;
}

/** What `createConnection` from @playwright/mcp returns: an MCP server we can attach a transport to. */
interface ConnectableServer {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
}

export interface LaunchOptions {
  profileDir: string;
  headed: boolean;
  downloadsDir: string;
  /** Explicit Chrome executable; undefined = look in the usual install places. */
  chromePath: string | undefined;
}

export interface Launched {
  context: BrowserContextLike;
  /** True when the browser is installed Google Chrome (needed for Spawned Chats); false for bundled Chromium. */
  chrome: boolean;
}

/** Seams for tests: the real ones load @playwright/mcp and launch Chrome or Chromium. */
export interface BrowserDeps {
  createConnection(
    config: Record<string, unknown>,
    contextGetter: () => Promise<BrowserContextLike>,
  ): Promise<ConnectableServer>;
  launch(options: LaunchOptions): Promise<Launched>;
}

/** Never exposed: runs arbitrary code in this server's process. */
const HIDDEN_TOOLS = new Set(["browser_run_code_unsafe", "browser_install"]);
const BASE_CAPS = ["core", "core-navigation", "core-tabs", "core-input", "testing"];
const INSTALL_HINT = "Chromium is not installed. Run `npx playwright install chromium` in the web-io-mcp folder, then retry.";

const realDeps: BrowserDeps = {
  async createConnection(config, contextGetter) {
    const { createConnection } = await import("@playwright/mcp");
    // Our context getter returns a real BrowserContext; the narrow type is only for tests.
    return createConnection(config, contextGetter as never) as unknown as Promise<ConnectableServer>;
  },
  async launch(options) {
    fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
    const chromePath = findChrome(options.chromePath);
    if (chromePath) return { context: await launchChromeOverCdp(chromePath, options), chrome: true };
    log.warn("Google Chrome not found: the browser falls back to bundled Chromium, and Spawned Chats are unavailable.");
    const { chromium } = await import("playwright");
    const context = await chromium.launchPersistentContext(options.profileDir, {
      headless: !options.headed,
      acceptDownloads: true,
      downloadsPath: options.downloadsDir,
      viewport: { width: 1280, height: 800 },
    });
    return { context, chrome: false };
  },
};

const CHROME_PATHS: Record<string, string[]> = {
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
  linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome"],
  win32: [
    path.join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
  ],
};

function findChrome(explicit: string | undefined): string | undefined {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`MCP_BROWSER_CHROME_PATH does not exist: ${explicit}`);
    return explicit;
  }
  return (CHROME_PATHS[process.platform] ?? []).find((p) => fs.existsSync(p));
}

/**
 * Open installed Chrome on `url` with the Browser Profile and nothing automated attached,
 * so the user can sign in by hand (Google refuses sign-in in automated browsers). Resolves
 * when the user quits Chrome.
 */
export async function openLoginBrowser(options: { profileDir: string; chromePath: string | undefined; url: string }): Promise<void> {
  const chromePath = findChrome(options.chromePath);
  if (!chromePath) throw new Error("Google Chrome not found. Install it or set MCP_BROWSER_CHROME_PATH.");
  fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
  const child = spawn(
    chromePath,
    [
      `--user-data-dir=${options.profileDir}`,
      "--use-mock-keychain",
      "--password-store=basic",
      "--no-first-run",
      "--no-default-browser-check",
      options.url,
    ],
    { stdio: "ignore" },
  );
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
}

const CHROME_START_TIMEOUT_MS = 20_000;

/**
 * Start installed Chrome as a plain process and attach Playwright over CDP. Gemini never
 * answers when Playwright launches the browser itself; see ADR 0003. The returned context's
 * `close()` disconnects and stops the Chrome process.
 */
async function launchChromeOverCdp(chromePath: string, { profileDir, headed }: LaunchOptions): Promise<BrowserContextLike> {
  const portFile = path.join(profileDir, "DevToolsActivePort");
  fs.rmSync(portFile, { force: true });
  const child = spawn(
    chromePath,
    [
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profileDir}`,
      // Cookies are encrypted with the mock keychain; without it the profile looks signed out.
      "--use-mock-keychain",
      "--password-store=basic",
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,800",
      ...(headed ? [] : ["--headless", ...userAgentArg(chromePath)]),
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let exited = false;
  const exitedPromise = new Promise<void>((resolve) => {
    child.once("exit", () => {
      exited = true;
      resolve();
    });
    child.once("error", () => {
      exited = true;
      resolve();
    });
  });
  const stop = async () => {
    if (exited) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exitedPromise;
    clearTimeout(timer);
  };
  try {
    const port = await waitForPort(portFile, () => exited);
    const { chromium } = await import("playwright");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const disconnect = browser.close.bind(browser);
    browser.once("disconnected", () => void stop());
    // Closing the context (idle, shutdown, browser_close) must stop Chrome, not just detach.
    context.close = async () => {
      await disconnect().catch(() => {});
      await stop();
    };
    return context;
  } catch (err) {
    await stop();
    throw err;
  }
}

const UA_PLATFORM: Record<string, string> = {
  darwin: "Macintosh; Intel Mac OS X 10_15_7",
  win32: "Windows NT 10.0; Win64; x64",
  linux: "X11; Linux x86_64",
};

/**
 * Headless Chrome says "HeadlessChrome" in its user agent, and Gemini then never answers.
 * Send the user agent a normal Chrome of the same major version would send.
 */
function userAgentArg(chromePath: string): string[] {
  try {
    const version = execFileSync(chromePath, ["--version"], { encoding: "utf8", timeout: 5_000 });
    const major = /(\d+)\.\d+\.\d+/.exec(version)?.[1];
    if (!major) return [];
    const platform = UA_PLATFORM[process.platform] ?? UA_PLATFORM.linux;
    return [`--user-agent=Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`];
  } catch (err) {
    log.warn(`could not read the Chrome version, so headless Chrome keeps its HeadlessChrome user agent: ${(err as Error).message}`);
    return [];
  }
}

async function waitForPort(portFile: string, hasExited: () => boolean): Promise<number> {
  const deadline = Date.now() + CHROME_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (hasExited()) {
      throw new Error("The browser profile is in use by another browser (another web-io-mcp, or a headed login window). Close it and retry.");
    }
    try {
      const port = Number(fs.readFileSync(portFile, "utf8").split("\n")[0]);
      if (port > 0) return port;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Chrome did not open its DevTools port within ${CHROME_START_TIMEOUT_MS / 1000}s.`);
}

function friendlyLaunchError(err: unknown): Error {
  const message = (err as Error)?.message ?? String(err);
  if (/Executable doesn't exist|npx playwright install/i.test(message)) return new Error(INSTALL_HINT);
  if (/ProcessSingleton|SingletonLock|profile.*(in use|locked)/i.test(message)) {
    return new Error(
      "The browser profile is in use by another browser (another web-io-mcp, or a headed login window). Close it and retry.",
    );
  }
  return err instanceof Error ? err : new Error(message);
}

/**
 * The Shared Browser: one @playwright/mcp instance running in this process, used by
 * every client. The browser (installed Chrome, else bundled Chromium; see ADR 0003) starts on
 * the first browser call, calls run one at a time,
 * and the browser closes after `browserIdleMs` without a call (the Browser Profile on
 * disk keeps logins, so the next call picks up where the user left off).
 */
export class BrowserManager {
  private client: Client | undefined;
  private server: ConnectableServer | undefined;
  private proxied: ProxiedTool[] = [];
  private context: BrowserContextLike | undefined;
  private launching: Promise<BrowserContextLike> | undefined;
  private chrome = false;
  /** Long-running work (Spawned Chats) that must keep the browser open. */
  private holds = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly tempDir: string;

  constructor(
    private readonly config: Pick<
      Config,
      | "browserHeaded"
      | "browserProfileDir"
      | "browserIdleMs"
      | "browserCaps"
      | "browserChromePath"
      | "callTimeoutMs"
      | "upstreamTimeoutMs"
    >,
    private readonly deps: BrowserDeps = realDeps,
  ) {
    this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-io-mcp-browser-"));
  }

  /** Connect to the in-process Playwright server and load its tool list. Does not launch Chromium. */
  async start(): Promise<void> {
    const server = await this.deps.createConnection(
      {
        browser: { browserName: "chromium", isolated: false },
        capabilities: [...BASE_CAPS, ...this.config.browserCaps],
        outputDir: path.join(this.tempDir, "output"),
        // This server checks every file argument against the roots before forwarding
        // (see tools/browser.ts) and blocks file: URLs itself; Playwright's own check
        // only knows a single workspace folder.
        allowUnrestrictedFileAccess: true,
        imageResponses: "allow",
        webmcp: false,
        timeouts: { navigation: Math.max(5_000, this.config.callTimeoutMs) },
      },
      () => this.openContext(),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: SERVER_NAME, version: SERVER_VERSION });
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    this.server = server;
    this.client = client;
    this.proxied = tools.filter((t) => !HIDDEN_TOOLS.has(t.name)).map((t) => this.toProxied(t));
    log.info("browser tools ready", { tools: this.proxied.length, headed: this.config.browserHeaded });
  }

  private toProxied(t: Tool): ProxiedTool {
    return {
      name: t.name,
      upstreamTool: t.name,
      upstream: "browser",
      title: t.title ?? t.annotations?.title,
      description: t.description ?? "",
      inputSchema: passThroughSchema(t.inputSchema),
      annotations: t.annotations,
    };
  }

  tools(): ProxiedTool[] {
    return this.proxied;
  }

  get isOpen(): boolean {
    return this.context !== undefined;
  }

  /** Playwright asks for a context when its first tool call arrives, and again after the old one closed. */
  private openContext(): Promise<BrowserContextLike> {
    if (this.context) return Promise.resolve(this.context);
    this.launching ??= this.deps
      .launch({
        profileDir: this.config.browserProfileDir,
        headed: this.config.browserHeaded,
        downloadsDir: path.join(this.tempDir, "downloads"),
        chromePath: this.config.browserChromePath,
      })
      .then(({ context, chrome }) => {
        this.context = context;
        this.chrome = chrome;
        context.once("close", () => {
          if (this.context === context) this.context = undefined;
        });
        log.info("browser launched");
        return context;
      })
      .catch((err) => {
        throw friendlyLaunchError(err);
      })
      .finally(() => {
        this.launching = undefined;
      });
    return this.launching;
  }

  /** Forward one call. Calls from every client run one at a time, in arrival order. */
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    const run = async (): Promise<CallToolResult> => {
      signal?.throwIfAborted();
      const client = this.client;
      if (!client) throw new Error("Browser tools are not started.");
      clearTimeout(this.idleTimer);
      try {
        const result = (await client.callTool({ name: tool, arguments: args }, undefined, {
          signal,
          timeout: this.config.upstreamTimeoutMs,
          resetTimeoutOnProgress: true,
        })) as CallToolResult;
        return rewriteInstallErrors(result);
      } finally {
        this.armIdleTimer();
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  /** Whether the open browser is installed Google Chrome. Only meaningful once a context is open. */
  get isChrome(): boolean {
    return this.context !== undefined && this.chrome;
  }

  /** Run `fn` in the call queue, so it never interleaves with a browser_* call. Keep it short. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      clearTimeout(this.idleTimer);
      try {
        return await fn();
      } finally {
        this.armIdleTimer();
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  /** Keep the browser open (no idle shutdown) until the returned release function is called. */
  hold(): () => void {
    this.holds++;
    clearTimeout(this.idleTimer);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      this.armIdleTimer();
    };
  }

  /** Open a new tab in the Shared Browser, launching it if needed. */
  async newPage(): Promise<unknown> {
    const context = (await this.openContext()) as BrowserContextLike & { newPage?: () => Promise<unknown> };
    if (!context.newPage) throw new Error("This browser cannot open tabs.");
    return context.newPage();
  }

  private armIdleTimer(): void {
    clearTimeout(this.idleTimer);
    if (this.holds > 0) return;
    this.idleTimer = setTimeout(() => void this.closeContext("idle"), this.config.browserIdleMs);
    this.idleTimer.unref();
  }

  private async closeContext(reason: string): Promise<void> {
    const context = this.context;
    if (!context) return;
    this.context = undefined;
    log.info(`browser closed (${reason})`);
    await context.close().catch((err) => log.debug(`browser close failed: ${(err as Error).message}`));
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    await this.closeContext("shutdown");
    await this.client?.close().catch(() => {});
    await this.server?.close().catch(() => {});
    this.client = undefined;
    fs.rmSync(this.tempDir, { recursive: true, force: true });
  }
}

/** Playwright reports a missing browser inside an error result; replace it with the install command. */
function rewriteInstallErrors(result: CallToolResult): CallToolResult {
  if (!result.isError) return result;
  const missing = result.content.some(
    (c) => c.type === "text" && /Executable doesn't exist|Chromium is not installed/.test(c.text),
  );
  return missing ? { content: [{ type: "text", text: `Error: ${INSTALL_HINT}` }], isError: true } : result;
}
