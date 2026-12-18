import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { createMcpServer } from "../src/server.js";
import { UpstreamManager, expandVars, resolveUpstreams } from "../src/upstream/manager.js";
import { makeConfig } from "./helpers.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "upstream-server.mjs");

interface TextResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

async function connect(config: Config, upstreams: UpstreamManager): Promise<Client> {
  const server = createMcpServer(config, upstreams);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "upstream-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const text = (r: TextResult) => r.content.find((c) => c.type === "text")?.text ?? "";

describe("proxying project MCP servers", () => {
  let root = "";
  let config: Config;
  let upstreams: UpstreamManager;
  let client: Client;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "lcm-upstream-"));
    process.env.LCM_TEST_TOKEN = "tok-123";
    await fs.writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "fake-studio": {
            command: process.execPath,
            args: [FIXTURE],
            env: { FAKE_TOKEN: "${LCM_TEST_TOKEN}" },
          },
          ignored: { command: "definitely-not-a-real-command" },
        },
      }),
    );
    config = makeConfig([{ alias: "proj", path: root }], { upstreams: [{ name: "fake-studio" }] });
    upstreams = new UpstreamManager(config);
    await upstreams.start();
    client = await connect(config, upstreams);
  });

  afterAll(async () => {
    await client?.close();
    await upstreams?.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("lists upstream tools with their prefix and original JSON schema", async () => {
    const { tools } = await client.listTools();
    const echo = tools.find((t) => t.name === "fake_studio__echo");
    expect(echo).toBeDefined();
    expect(echo!.description).toBe("[fake-studio] Echo the message back.");
    expect(echo!.inputSchema.properties).toMatchObject({
      message: { type: "string", description: "Text to echo" },
      times: { type: "integer" },
    });
    expect(echo!.inputSchema.required).toEqual(["message"]);
    expect(echo!.annotations?.readOnlyHint).toBe(true);
    expect(tools.some((t) => t.name === "upstream_servers")).toBe(true);
    expect(tools.some((t) => t.name.startsWith("ignored__"))).toBe(false);
  });

  it("forwards calls and arguments", async () => {
    const r = (await client.callTool({ name: "fake_studio__echo", arguments: { message: "ab", times: 2 } })) as TextResult;
    expect(r.isError).toBeFalsy();
    expect(text(r)).toBe("abab");
  });

  it("runs the server in its project root with expanded env", async () => {
    const r = (await client.callTool({ name: "fake_studio__where", arguments: {} })) as TextResult;
    const info = JSON.parse(text(r));
    expect(await fs.realpath(info.cwd)).toBe(await fs.realpath(root));
    expect(info.token).toBe("tok-123");
  });

  it("passes upstream tool errors through", async () => {
    const r = (await client.callTool({ name: "fake_studio__boom", arguments: {} })) as TextResult;
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("kaboom");
  });

  it("reports status and reconnects", async () => {
    const r = (await client.callTool({ name: "upstream_servers", arguments: { reconnect: "all" } })) as TextResult;
    const status = JSON.parse(text(r));
    expect(status.servers[0]).toMatchObject({ name: "fake-studio", root: "proj", connected: true, transport: "stdio" });
    const again = (await client.callTool({ name: "fake_studio__echo", arguments: { message: "ok" } })) as TextResult;
    expect(text(again)).toBe("ok");
  });
});

describe("resolving MCP_UPSTREAMS", () => {
  it("reports missing servers and ambiguous names without throwing", async () => {
    const a = await fs.mkdtemp(path.join(os.tmpdir(), "lcm-up-a-"));
    const b = await fs.mkdtemp(path.join(os.tmpdir(), "lcm-up-b-"));
    const mcp = JSON.stringify({ mcpServers: { s: { command: "node" }, web: { type: "http", url: "https://x.test/mcp" } } });
    await fs.writeFile(path.join(a, ".mcp.json"), mcp);
    await fs.writeFile(path.join(b, ".mcp.json"), mcp);
    const roots = [
      { alias: "a", path: a },
      { alias: "b", path: b },
    ];
    const { specs, errors } = resolveUpstreams(
      [{ name: "s" }, { name: "nope" }, { root: "a", name: "s" }, { root: "b", name: "s" }, { root: "a", name: "web" }],
      roots,
    );
    expect(errors.map((e) => e.split(":")[0])).toEqual(["s", "nope"]);
    expect(specs.map((s) => s.prefix)).toEqual(["a_s", "b_s", "web"]);
    expect(specs[2]!.launch.kind).toBe("http");
    await fs.rm(a, { recursive: true, force: true });
    await fs.rm(b, { recursive: true, force: true });
  });

  it("expands ${VAR} and ${VAR:-default}", () => {
    expect(expandVars("${A}/${B:-dflt}/${C}", { A: "x" })).toBe("x/dflt/");
  });
});
