import fs from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHttpServer } from "../src/transports/http.js";
import { makeConfig } from "./helpers.js";

const TOKEN = "http-test-token-0123456789abcdef";

async function readBody(res: Response): Promise<unknown> {
  const raw = await res.text();
  if (!raw) return undefined;
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream") || raw.includes("\ndata:") || raw.startsWith("data:")) {
    const data = raw
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .find((line) => line.startsWith("{"));
    if (!data) throw new Error(`No JSON event in SSE body: ${raw}`);
    return JSON.parse(data) as unknown;
  }
  return JSON.parse(raw) as unknown;
}

describe("HTTP transport", () => {
  let root = "";
  let httpServer: HttpServer;
  let baseUrl = "";
  const alias = "proj";

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-http-"));
    await fs.writeFile(path.join(root, "hello.txt"), "hi\n");
    const config = makeConfig([{ alias, path: root }], {
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      authToken: TOKEN,
    });
    httpServer = await startHttpServer(config);
    const address = httpServer.address();
    if (address === null || typeof address === "string") {
      throw new Error("HTTP server did not bind a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (httpServer) {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  async function postMcp(token?: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    return fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify(
        body ?? {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "http-test", version: "1.0.0" },
          },
        },
      ),
    });
  }

  it("serves /health without authentication", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; name: string; rootsCount: number };
    expect(body.status).toBe("ok");
    expect(body.name).toBe("local-coding-mcp");
    expect(body.rootsCount).toBe(1);
  });

  it("returns 401 when the bearer token is missing or wrong", async () => {
    const missing = await postMcp();
    expect(missing.status).toBe(401);
    const missingBody = (await readBody(missing)) as { error: { message: string } };
    expect(missingBody.error.message).toMatch(/Unauthorized/);
    expect(missing.headers.get("www-authenticate")).toMatch(/Bearer/);

    const wrong = await postMcp("wrong-token-value-0123456789");
    expect(wrong.status).toBe(401);
    const wrongBody = (await readBody(wrong)) as { error: { message: string } };
    expect(wrongBody.error.message).toMatch(/Unauthorized/);
  });

  it("accepts initialize, tools/list, and a list_roots call with a valid token", async () => {
    const initRes = await postMcp(TOKEN);
    expect(initRes.status).toBe(200);
    const initBody = (await readBody(initRes)) as {
      result: { protocolVersion: string; serverInfo: { name: string }; capabilities: { tools?: unknown } };
    };
    expect(initBody.result.serverInfo.name).toBe("local-coding-mcp");
    expect(initBody.result.protocolVersion).toBeTruthy();
    expect(initBody.result.capabilities.tools).toBeDefined();

    const listRes = await postMcp(TOKEN, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(listRes.status).toBe(200);
    const listBody = (await readBody(listRes)) as { result: { tools: Array<{ name: string }> } };
    const names = listBody.result.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["list_roots", "read_file", "grep_search", "list_project_skills"]));

    const callRes = await postMcp(TOKEN, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_roots", arguments: {} },
    });
    expect(callRes.status).toBe(200);
    const callBody = (await readBody(callRes)) as {
      result: { isError?: boolean; content: Array<{ type: string; text?: string }> };
    };
    expect(callBody.result.isError).toBeFalsy();
    const text = callBody.result.content.find((block) => block.type === "text")?.text ?? "";
    expect(text).toContain(alias);
    expect(text).toContain(await fs.realpath(root));
  });
});
