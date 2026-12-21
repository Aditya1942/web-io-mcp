import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserManager } from "../src/browser/manager.js";
import { createMcpServer } from "../src/server.js";
import { makeConfig } from "./helpers.js";

// Talks to the real Gemini with the real Browser Profile, so it is opt-in:
//   GEMINI_REAL=1 npx vitest run test/gemini-real.test.ts
// Needs Google Chrome and a profile already signed in to Google (see README, Spawned Chats).
const enabled = process.env.GEMINI_REAL === "1";
const profile = process.env.MCP_BROWSER_PROFILE ?? path.join(os.homedir(), ".web-io-mcp", "browser-profile");

interface Result {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

describe.skipIf(!enabled)("Spawned Chats against the real Gemini", () => {
  let tmp = "";
  let browser: BrowserManager;
  let client: Client;

  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcm-gemini-real-")));
    const config = makeConfig([{ alias: "proj", path: tmp }], {
      enableBrowser: true,
      enableGeminiSpawn: true,
      browserProfileDir: profile,
    });
    browser = new BrowserManager(config);
    await browser.start();
    const server = createMcpServer(config, undefined, browser);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "real-gemini-test", version: "1" });
    await server.connect(b);
    await client.connect(a);
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await browser?.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("spawns a chat and returns its markdown reply, then reads it back by URL", async () => {
    const spawned = (await client.callTool(
      {
        name: "gemini_spawn_chat",
        arguments: { prompt: "Reply with exactly a markdown bullet list of these words: alpha, beta. Nothing else.", timeout_seconds: 120 },
      },
      undefined,
      { timeout: 180_000 },
    )) as Result;
    expect(spawned.isError, spawned.content[0]?.text).toBeFalsy();
    const s = spawned.structuredContent!;
    expect(s.status, JSON.stringify(s)).toBe("done");
    expect(s.format).toBe("markdown");
    expect(String(s.chatUrl)).toMatch(/^https:\/\/gemini\.google\.com\/app\/[\w-]+$/);
    expect(String(s.reply)).toMatch(/^\s*[*-] +alpha/im);

    const read = (await client.callTool(
      { name: "gemini_read_chat", arguments: { chat_url: s.chatUrl } },
      undefined,
      { timeout: 120_000 },
    )) as Result;
    expect(read.isError, read.content[0]?.text).toBeFalsy();
    expect(String(read.structuredContent!.reply)).toMatch(/beta/i);
  }, 300_000);
});
