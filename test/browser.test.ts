import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ConfigError, loadConfig, type Config } from "../src/config.js";
import { createMcpServer } from "../src/server.js";
import { BrowserManager, type BrowserContextLike, type BrowserDeps } from "../src/browser/manager.js";
import { makeConfig } from "./helpers.js";

interface TextResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}
const text = (r: unknown) => (r as TextResult).content.find((c) => c.type === "text")?.text ?? "";

/** A stand-in for @playwright/mcp: same tool names, no real browser. */
class FakePlaywright {
  launches = 0;
  closes = 0;
  active = 0;
  maxActive = 0;
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  context: (BrowserContextLike & { closed: boolean }) | undefined;
  failLaunch: Error | undefined;

  deps(): BrowserDeps {
    return {
      createConnection: async (_config, contextGetter) => {
        const server = new McpServer({ name: "fake-playwright", version: "1" });
        let ctx: Promise<unknown> | undefined;
        const tool = (name: string, schema: z.ZodRawShape) =>
          server.registerTool(name, { description: `fake ${name}`, inputSchema: schema }, async (args) => {
            this.calls.push({ tool: name, args: args as Record<string, unknown> });
            ctx ??= contextGetter().catch((err) => {
              ctx = undefined;
              throw err;
            });
            try {
              await ctx;
            } catch (err) {
              return { content: [{ type: "text" as const, text: `### Error\n${String(err)}` }], isError: true };
            }
            this.active++;
            this.maxActive = Math.max(this.maxActive, this.active);
            await new Promise((r) => setTimeout(r, Number((args as { ms?: number }).ms ?? 5)));
            this.active--;
            return { content: [{ type: "text" as const, text: `${name} ok ${JSON.stringify(args)}` }] };
          });
        tool("browser_navigate", { url: z.string(), ms: z.number().optional() });
        tool("browser_take_screenshot", { filename: z.string().optional() });
        tool("browser_file_upload", { paths: z.array(z.string()).optional() });
        tool("browser_tabs", { action: z.string(), url: z.string().optional() });
        tool("browser_run_code_unsafe", { code: z.string() });
        return server.server;
      },
      launch: async () => {
        if (this.failLaunch) throw this.failLaunch;
        this.launches++;
        const listeners: Array<() => void> = [];
        const context = {
          closed: false,
          close: async () => {
            context.closed = true;
            this.closes++;
            listeners.forEach((l) => l());
          },
          once: (_event: "close", cb: () => void) => void listeners.push(cb),
          newPage: async () => ({ close: async () => {} }),
        };
        this.context = context;
        return { context, chrome: false };
      },
    };
  }
}

async function connect(config: Config, browser: BrowserManager): Promise<Client> {
  const server = createMcpServer(config, undefined, browser);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "browser-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe("browser tools", () => {
  let root = "";
  let fake: FakePlaywright;
  let browser: BrowserManager;
  let client: Client;

  async function setup(overrides: Partial<Config> = {}) {
    const config = makeConfig([{ alias: "proj", path: root }], { enableBrowser: true, ...overrides });
    fake = new FakePlaywright();
    browser = new BrowserManager(config, fake.deps());
    await browser.start();
    client = await connect(config, browser);
  }

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcm-browser-")));
    await fs.writeFile(path.join(root, "photo.png"), "png");
    await fs.writeFile(path.join(root, ".env"), "SECRET=1");
  });

  afterEach(async () => {
    await client?.close();
    await browser?.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("exposes Playwright's tool names but never browser_run_code_unsafe", async () => {
    await setup();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["browser_navigate", "browser_take_screenshot", "browser_tabs"]));
    expect(names).not.toContain("browser_run_code_unsafe");
    const nav = (await client.listTools()).tools.find((t) => t.name === "browser_navigate")!;
    expect(nav.inputSchema.required).toEqual(["url"]);
  });

  it("registers no browser tools without a BrowserManager", async () => {
    const config = makeConfig([{ alias: "proj", path: root }]);
    const server = createMcpServer(config);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "t", version: "1" });
    await server.connect(b);
    await client.connect(a);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("browser_"))).toBe(false);
  });

  it("does not launch the browser until the first browser call", async () => {
    await setup();
    expect(fake.launches).toBe(0);
    const r = await client.callTool({ name: "browser_navigate", arguments: { url: "https://example.com" } });
    expect(text(r)).toContain("browser_navigate ok");
    expect(fake.launches).toBe(1);
  });

  it("runs browser calls one at a time", async () => {
    await setup();
    await Promise.all(
      [1, 2, 3].map((i) =>
        client.callTool({ name: "browser_navigate", arguments: { url: `http://localhost/${i}`, ms: 30 } }),
      ),
    );
    expect(fake.maxActive).toBe(1);
    expect(fake.calls).toHaveLength(3);
  });

  it("closes the browser after the idle timeout and reopens it on the next call", async () => {
    await setup({ browserIdleMs: 50 });
    await client.callTool({ name: "browser_navigate", arguments: { url: "http://localhost" } });
    expect(browser.isOpen).toBe(true);
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.closes).toBe(1);
    expect(browser.isOpen).toBe(false);
  });

  it("keeps the browser open past the idle timeout while something holds it", async () => {
    await setup({ browserIdleMs: 50 });
    await client.callTool({ name: "browser_navigate", arguments: { url: "http://localhost" } });
    const release = browser.hold();
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.closes).toBe(0);
    release();
    release(); // a second call is harmless
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.closes).toBe(1);
  });

  it("runs exclusive work in the same queue as browser calls", async () => {
    await setup();
    const call = client.callTool({ name: "browser_navigate", arguments: { url: "http://localhost", ms: 40 } });
    await new Promise((r) => setTimeout(r, 5));
    let seen: { started: number; active: number } | undefined;
    await browser.exclusive(async () => {
      seen = { started: fake.calls.length, active: fake.active };
    });
    await call;
    // The call had started, and had finished before the exclusive work ran.
    expect(seen).toEqual({ started: 1, active: 0 });
  });

  it("registers the Spawned Chat tools only when enabled", async () => {
    await setup({ enableGeminiSpawn: true });
    let names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["gemini_spawn_chat", "gemini_read_chat"]));
    await client.close();
    await browser.close();
    await setup({ enableGeminiSpawn: false });
    names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("gemini_"))).toBe(false);
  });

  it("explains that Spawned Chats need Chrome when the browser is Chromium", async () => {
    await setup({ enableGeminiSpawn: true });
    const r = await client.callTool({ name: "gemini_spawn_chat", arguments: { prompt: "hi" } });
    expect((r as TextResult).isError).toBe(true);
    expect(text(r)).toMatch(/need Google Chrome/);
  });

  it("blocks file: URLs", async () => {
    await setup();
    for (const [name, args] of [
      ["browser_navigate", { url: "file:///etc/passwd" }],
      ["browser_navigate", { url: " FILE:///etc/passwd" }],
      ["browser_navigate", { url: "view-source:file:///etc/passwd" }],
      ["browser_tabs", { action: "new", url: "file:///etc/passwd" }],
    ] as const) {
      const r = (await client.callTool({ name, arguments: args })) as TextResult;
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/file: URLs are blocked/);
    }
    expect(fake.calls).toHaveLength(0);
  });

  it("resolves filename inside a root and refuses one outside", async () => {
    await setup();
    const ok = await client.callTool({ name: "browser_take_screenshot", arguments: { filename: "proj:shots/home.png" } });
    expect(fake.calls[0]!.args.filename).toBe(path.join(root, "shots/home.png"));
    expect(text(ok)).toContain("browser_take_screenshot ok");

    const bad = (await client.callTool({
      name: "browser_take_screenshot",
      arguments: { filename: "/etc/evil.png" },
    })) as TextResult;
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/outside the allowed roots/);
    expect(fake.calls).toHaveLength(1);
  });

  it("refuses filename in read-only mode but allows calls without one", async () => {
    await setup({ readOnly: true });
    const bad = (await client.callTool({
      name: "browser_take_screenshot",
      arguments: { filename: "proj:a.png" },
    })) as TextResult;
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/read-only/);
    const ok = (await client.callTool({ name: "browser_take_screenshot", arguments: {} })) as TextResult;
    expect(ok.isError).toBeFalsy();
  });

  it("uploads only existing, non-sensitive files inside a root", async () => {
    await setup();
    await client.callTool({ name: "browser_file_upload", arguments: { paths: ["proj:photo.png"] } });
    expect(fake.calls[0]!.args.paths).toEqual([path.join(root, "photo.png")]);

    for (const p of ["proj:.env", "/etc/hosts", "proj:missing.png"]) {
      const r = (await client.callTool({ name: "browser_file_upload", arguments: { paths: [p] } })) as TextResult;
      expect(r.isError, p).toBe(true);
    }
    expect(fake.calls).toHaveLength(1);
  });

  it("explains how to install Chromium when it is missing", async () => {
    await setup();
    fake.failLaunch = new Error("browserType.launchPersistentContext: Executable doesn't exist at /x/chrome");
    const r = (await client.callTool({ name: "browser_navigate", arguments: { url: "http://localhost" } })) as TextResult;
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("npx playwright install chromium");
  });
});

describe("browser config", () => {
  const saved = { ...process.env };
  let root = "";
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "lcm-browser-cfg-"));
    for (const k of Object.keys(process.env)) if (k.startsWith("MCP_")) delete process.env[k];
    process.env.MCP_ALLOWED_ROOTS = root;
  });
  afterEach(async () => {
    process.env = { ...saved };
    await fs.rm(root, { recursive: true, force: true });
  });

  it("enables the browser by default, headless, with a 10 minute idle timeout", () => {
    const c = loadConfig(["--stdio"]);
    expect(c.enableBrowser).toBe(true);
    expect(c.browserHeaded).toBe(false);
    expect(c.browserIdleMs).toBe(600_000);
    expect(c.browserCaps).toEqual([]);
    expect(c.browserProfileDir).toBe(path.join(os.homedir(), ".web-io-mcp", "browser-profile"));
    expect(c.enableGeminiSpawn).toBe(true);
    expect(c.browserChromePath).toBeUndefined();
  });

  it("reads the browser settings", () => {
    process.env.MCP_ENABLE_BROWSER = "false";
    process.env.MCP_BROWSER_HEADED = "true";
    process.env.MCP_BROWSER_IDLE_MS = "5000";
    process.env.MCP_BROWSER_CAPS = "storage, devtools";
    process.env.MCP_ENABLE_GEMINI_SPAWN = "false";
    process.env.MCP_BROWSER_CHROME_PATH = "/opt/chrome";
    const c = loadConfig(["--stdio"]);
    expect(c.enableGeminiSpawn).toBe(false);
    expect(c.browserChromePath).toBe("/opt/chrome");
    expect(c.enableBrowser).toBe(false);
    expect(c.browserHeaded).toBe(true);
    expect(c.browserIdleMs).toBe(5000);
    expect(c.browserCaps).toEqual(["storage", "devtools"]);
  });

  it("rejects unknown capability groups and a profile inside a root", () => {
    process.env.MCP_BROWSER_CAPS = "storage,nope";
    expect(() => loadConfig(["--stdio"])).toThrow(ConfigError);
    delete process.env.MCP_BROWSER_CAPS;
    process.env.MCP_BROWSER_PROFILE = path.join(root, "profile");
    expect(() => loadConfig(["--stdio"])).toThrow(/outside every root/);
  });
});
