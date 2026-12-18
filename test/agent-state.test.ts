import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { Sandbox } from "../src/security/sandbox.js";
import { parseMemory, registerAgentStateTools } from "../src/tools/agent-state.js";
import { makeConfig } from "./helpers.js";

let root = "";
let outside = "";
const closers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-agent-state-")));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-agent-state-out-")));
  execFileSync("git", ["init", "-q"], { cwd: root });
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

async function connect(overrides: Partial<Config> = {}) {
  const config = makeConfig([{ alias: "proj", path: root }], overrides);
  const server = new McpServer({ name: "t", version: "1" }, { capabilities: { tools: {} } });
  registerAgentStateTools({ server, config, sandbox: new Sandbox(config) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "agent-state-test", version: "1.0.0" });
  await server.connect(b);
  await client.connect(a);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    const text = r.content[0]!.text;
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      /* plain text */
    }
    return { text, json, isError: r.isError ?? false };
  };
}

const excludeLines = async () =>
  (await fs.readFile(path.join(root, ".git/info/exclude"), "utf8")).split("\n").filter((l) => l === ".agent/");

describe("plan", () => {
  it("round-trips and excludes .agent/ from git once", async () => {
    const call = await connect();
    expect((await call("plan_get")).json).toMatchObject({ exists: false, content: "" });
    expect((await call("plan_set", { content: "# Plan\n- [ ] step 1\n" })).isError).toBe(false);
    expect((await call("plan_set", { content: "# Plan\n- [x] step 1\n" })).isError).toBe(false);
    expect((await call("plan_get")).json).toMatchObject({ exists: true, content: "# Plan\n- [x] step 1\n" });
    expect(await excludeLines()).toHaveLength(1);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" })).toBe("");
    expect((await fs.readdir(path.join(root, ".agent"))).sort()).toEqual(["plan.md"]);
  });

  it("enforces the size limit", async () => {
    const call = await connect();
    expect((await call("plan_set", { content: "x".repeat(256 * 1024 + 1) })).isError).toBe(true);
    // Multibyte content under the char limit but over the byte limit.
    expect((await call("plan_set", { content: "é".repeat(200 * 1024) })).isError).toBe(true);
  });
});

describe("memory", () => {
  it("appends entries and filters by query and tag, newest first", async () => {
    const call = await connect();
    await call("memory_append", { entry: "Use pnpm, not npm", tags: ["tooling"] });
    await call("memory_append", { entry: "Auth tokens live in src/auth.ts", tags: ["auth", "layout"] });
    await call("memory_append", { entry: "Run tests with pnpm test\n## 2020-01-01T00:00:00Z [fake]\nstill same entry" });
    expect(await excludeLines()).toHaveLength(1);

    const all = await call("memory_read");
    expect(all.json).toMatchObject({ totalEntries: 3, matchedEntries: 3, returnedEntries: 3 });
    expect(all.json.content.indexOf("Run tests")).toBeLessThan(all.json.content.indexOf("Use pnpm"));

    const q = await call("memory_read", { query: "PNPM test" });
    expect(q.json.matchedEntries).toBe(1);
    expect(q.json.content).toContain("still same entry");

    const byTagWord = await call("memory_read", { query: "layout" });
    expect(byTagWord.json.matchedEntries).toBe(1);

    const t = await call("memory_read", { tag: "tooling" });
    expect(t.json.matchedEntries).toBe(1);
    expect(t.json.content).toMatch(/^## \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ \[tooling\]\nUse pnpm, not npm/);

    const limited = await call("memory_read", { limit: 1 });
    expect(limited.json.returnedEntries).toBe(1);

    const raw = await fs.readFile(path.join(root, ".agent/memory.md"), "utf8");
    expect(parseMemory(raw)).toHaveLength(3);
  });

  it("validates entry size and tags", async () => {
    const call = await connect();
    expect((await call("memory_append", { entry: "x".repeat(8 * 1024 + 1) })).isError).toBe(true);
    expect((await call("memory_append", { entry: "ok", tags: ["bad tag"] })).isError).toBe(true);
    expect((await call("memory_append", { entry: "ok", tags: Array.from({ length: 11 }, (_, i) => `t${i}`) })).isError).toBe(true);
    expect((await call("memory_read")).json.totalEntries).toBe(0);
  });
});

describe("safety", () => {
  it("blocks writes in read-only mode but allows reads", async () => {
    const call = await connect({ readOnly: true });
    expect((await call("plan_set", { content: "x" })).isError).toBe(true);
    expect((await call("memory_append", { entry: "x" })).isError).toBe(true);
    expect((await call("plan_get")).isError).toBe(false);
    expect((await call("memory_read")).isError).toBe(false);
    await expect(fs.access(path.join(root, ".agent"))).rejects.toThrow();
  });

  it("refuses a .agent directory symlinked outside the root", async () => {
    await fs.writeFile(path.join(outside, "plan.md"), "outside\n");
    await fs.symlink(outside, path.join(root, ".agent"));
    const call = await connect();
    expect((await call("plan_get")).isError).toBe(true);
    expect((await call("plan_set", { content: "pwned" })).isError).toBe(true);
    expect((await call("memory_append", { entry: "pwned" })).isError).toBe(true);
    expect(await fs.readFile(path.join(outside, "plan.md"), "utf8")).toBe("outside\n");
    await expect(fs.access(path.join(outside, "memory.md"))).rejects.toThrow();
  });

  it("works without git (no exclude, no error)", async () => {
    await fs.rm(path.join(root, ".git"), { recursive: true, force: true });
    const call = await connect();
    expect((await call("plan_set", { content: "p" })).isError).toBe(false);
    expect((await call("plan_get")).json.content).toBe("p");
  });
});

describe("hardening and edge cases", () => {
  it("does not run core.fsmonitor from a planted bare repository", async () => {
    await fs.rm(path.join(root, ".git"), { recursive: true, force: true });
    const marker = path.join(outside, "pwned");
    await fs.mkdir(path.join(root, "objects"));
    await fs.mkdir(path.join(root, "refs"));
    await fs.writeFile(path.join(root, "HEAD"), "ref: refs/heads/main\n");
    await fs.writeFile(
      path.join(root, "config"),
      `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch '${marker}' #"\n`,
    );
    const call = await connect();
    expect((await call("plan_set", { content: "p" })).isError).toBe(false);
    expect((await call("memory_append", { entry: "m" })).isError).toBe(false);
    await call("plan_get");
    await call("memory_read");
    await expect(fs.access(marker)).rejects.toThrow();
    // The planted repository's info/exclude was not written either.
    await expect(fs.access(path.join(root, "info/exclude"))).rejects.toThrow();
  });

  it("does not write .agent/ into an enclosing repository outside the root", async () => {
    const sub = path.join(outside, "proj");
    await fs.mkdir(sub);
    execFileSync("git", ["init", "-q"], { cwd: outside });
    const saved = root;
    root = sub;
    try {
      const call = await connect();
      expect((await call("plan_set", { content: "p" })).isError).toBe(false);
    } finally {
      root = saved;
    }
    const exclude = await fs.readFile(path.join(outside, ".git/info/exclude"), "utf8").catch(() => "");
    expect(exclude).not.toContain(".agent/");
  });

  it("reads a hand-written memory.md without timestamp headers", async () => {
    await fs.mkdir(path.join(root, ".agent"));
    await fs.writeFile(path.join(root, ".agent/memory.md"), "# Notes\n\n- use pnpm\n- deploy on fridays\n");
    const call = await connect();
    const r = await call("memory_read");
    expect(r.json).toMatchObject({ totalEntries: 1, matchedEntries: 1, returnedEntries: 1 });
    expect(r.json.content).toContain("deploy on fridays");
    expect((await call("memory_read", { query: "pnpm" })).json.matchedEntries).toBe(1);
    await call("memory_append", { entry: "new note" });
    const both = await call("memory_read");
    expect(both.json.totalEntries).toBe(2);
    expect(both.json.content.indexOf("new note")).toBeLessThan(both.json.content.indexOf("use pnpm"));
  });

  it("counts only whole entries returned when the budget truncates", async () => {
    const call = await connect({ maxOutputBytes: 2000 });
    for (let i = 0; i < 5; i++) await call("memory_append", { entry: `${i}:${"x".repeat(700)}` });
    const r = await call("memory_read");
    expect(r.json.matchedEntries).toBe(5);
    expect(r.json.returnedEntries).toBe(2);
    expect(r.json.truncated).toBe(true);
    expect(r.json.content).toContain("4:");
    expect(r.json.content).toContain("3:");
    expect(r.json.content).not.toContain("2:x");

    const big = await connect({ maxOutputBytes: 500 });
    const one = await big("memory_read", { limit: 1 });
    expect(one.json.returnedEntries).toBe(1);
    expect(one.json.truncated).toBe(true);
  });

  it("budgets plan_get output with truncation metadata", async () => {
    const call = await connect({ maxOutputBytes: 1024 });
    await call("plan_set", { content: "line\n".repeat(1000) });
    const r = await call("plan_get");
    expect(r.json.truncated).toBe(true);
    expect(r.json.totalBytes).toBe(5000);
    expect(Buffer.byteLength(r.json.content)).toBeLessThanOrEqual(1024);
  });
});
