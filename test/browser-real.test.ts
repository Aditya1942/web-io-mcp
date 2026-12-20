import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserManager } from "../src/browser/manager.js";
import { createMcpServer } from "../src/server.js";
import { makeConfig } from "./helpers.js";

// Runs only where Chromium is installed (`npx playwright install chromium`).
const chromiumInstalled = await chromium.launch().then(
  async (b) => {
    await b.close();
    return true;
  },
  () => false,
);

interface Result {
  content: Array<{ type: string; text?: string; mimeType?: string }>;
  isError?: boolean;
}
const text = (r: unknown) =>
  (r as Result).content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");

const PAGE = `<!doctype html><title>Counter</title>
<h1>Counter</h1>
<p id="out">Count: 0</p>
<button onclick="document.getElementById('out').textContent = 'Count: ' + (++window.n)">Add one</button>
<script>window.n = 0</script>`;

describe.skipIf(!chromiumInstalled)("browser tools with a real Chromium", () => {
  let tmp = "";
  let site: http.Server;
  let url = "";
  let browser: BrowserManager;
  let client: Client;

  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcm-browser-real-")));
    await fs.mkdir(path.join(tmp, "proj"));
    site = http.createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(PAGE));
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;

    const config = makeConfig([{ alias: "proj", path: path.join(tmp, "proj") }], {
      enableBrowser: true,
      browserProfileDir: path.join(tmp, "profile"),
    });
    browser = new BrowserManager(config);
    await browser.start();
    const server = createMcpServer(config, undefined, browser);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "real-browser-test", version: "1" });
    await server.connect(b);
    await client.connect(a);
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await browser?.close();
    await new Promise((r) => site?.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("navigates, clicks by snapshot ref, verifies text and returns a screenshot image", async () => {
    const nav = await client.callTool({ name: "browser_navigate", arguments: { url } });
    expect(text(nav)).toContain("Counter");

    const snap = text(await client.callTool({ name: "browser_snapshot", arguments: {} }));
    const ref = /button "Add one" \[ref=(\w+)\]/.exec(snap)?.[1];
    expect(ref, snap).toBeDefined();

    const click = (await client.callTool({
      name: "browser_click",
      arguments: { element: "Add one button", target: ref },
    })) as Result;
    expect(click.isError, text(click)).toBeFalsy();

    const verify = (await client.callTool({
      name: "browser_verify_text_visible",
      arguments: { text: "Count: 1" },
    })) as Result;
    expect(verify.isError, text(verify)).toBeFalsy();

    const shot = (await client.callTool({
      name: "browser_take_screenshot",
      arguments: { scale: "css", filename: "proj:shots/counter.png" },
    })) as Result;
    expect(shot.isError, text(shot)).toBeFalsy();
    expect(shot.content.some((c) => c.type === "image" && c.mimeType === "image/png")).toBe(true);
    expect((await fs.stat(path.join(tmp, "proj", "shots", "counter.png"))).size).toBeGreaterThan(0);
    expect(browser.isOpen).toBe(true);
  }, 60_000);
});
