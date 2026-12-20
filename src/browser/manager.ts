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
}

/** Seams for tests: the real ones load @playwright/mcp and launch Chromium. */
export interface BrowserDeps {
  createConnection(
    config: Record<string, unknown>,
    contextGetter: () => Promise<BrowserContextLike>,
  ): Promise<ConnectableServer>;
  launch(options: LaunchOptions): Promise<BrowserContextLike>;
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
  async launch({ profileDir, headed, downloadsDir }) {
    const { chromium } = await import("playwright");
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    return chromium.launchPersistentContext(profileDir, {
      headless: !headed,
      acceptDownloads: true,
      downloadsPath: downloadsDir,
      viewport: { width: 1280, height: 800 },
    });
  },
};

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
 * every client. Chromium starts on the first browser call, calls run one at a time,
 * and the browser closes after `browserIdleMs` without a call (the Browser Profile on
 * disk keeps logins, so the next call picks up where the user left off).
 */
export class BrowserManager {
  private client: Client | undefined;
  private server: ConnectableServer | undefined;
  private proxied: ProxiedTool[] = [];
  private context: BrowserContextLike | undefined;
  private launching: Promise<BrowserContextLike> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly tempDir: string;

  constructor(
    private readonly config: Pick<
      Config,
      "browserHeaded" | "browserProfileDir" | "browserIdleMs" | "browserCaps" | "callTimeoutMs" | "upstreamTimeoutMs"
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
      })
      .then((context) => {
        this.context = context;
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

  private armIdleTimer(): void {
    clearTimeout(this.idleTimer);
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
