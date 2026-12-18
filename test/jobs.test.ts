import fs from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHttpServer } from "../src/transports/http.js";
import { stopAllJobs } from "../src/util/jobs.js";
import { makeConfig } from "./helpers.js";

const TOKEN = "jobs-test-token-0123456789abcdef";

// Over HTTP on purpose: each call gets a fresh MCP server, and jobs must outlive it.
describe("jobs and batch file tools over HTTP", () => {
  let root = "";
  let httpServer: HttpServer;
  let client: Client;
  let url: URL;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-jobs-"));
    httpServer = await startHttpServer(
      makeConfig([{ alias: "proj", path: root }], {
        transport: "http",
        authToken: TOKEN,
        enableShell: true,
        callTimeoutMs: 5000,
        maxReadBytes: 1000,
        maxOutputBytes: 1000,
      }),
    );
    url = new URL(`http://127.0.0.1:${(httpServer.address() as { port: number }).port}/mcp`);
    client = new Client({ name: "jobs-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }),
    );
  });

  afterAll(async () => {
    await client?.close();
    await stopAllJobs();
    await new Promise((resolve) => httpServer.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    return { text: result.content[0]!.text, isError: result.isError ?? false };
  }
  const callJson = async (name: string, args: Record<string, unknown> = {}) => JSON.parse((await call(name, args)).text);

  it("returns a quick command's result directly", async () => {
    const r = await callJson("run_command", { command: "echo out; echo err >&2; exit 3" });
    expect(r).toMatchObject({ status: "exited", exitCode: 3, timedOut: false, stdout: "out\n", stderr: "err\n" });
  });

  it("hands back a slow command as a job and resumes its output by offset", async () => {
    const first = await callJson("run_command", { command: "echo one; sleep 1; echo two", waitMs: 300 });
    expect(first).toMatchObject({ status: "running", output: "one\n", nextOffset: 4 });
    const rest = await callJson("job_output", { jobId: first.jobId, offset: first.nextOffset });
    expect(rest).toMatchObject({ status: "exited", exitCode: 0, output: "two\n", hasMore: false });
  });

  it("keeps a background child as a running job and stops the whole tree", async () => {
    const r = await callJson("run_command", { command: "sleep 60 & echo $!", waitMs: 300 });
    expect(r.status).toBe("running");
    const pid = Number(r.output);
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(await callJson("stop_job", { jobId: r.jobId })).toMatchObject({ status: "stopped" });
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("kills a command at timeoutMs", async () => {
    expect(await callJson("run_command", { command: "sleep 60", timeoutMs: 200 })).toMatchObject({
      status: "timed_out",
      timedOut: true,
    });
  });

  it("keeps the end of long output", async () => {
    const r = await callJson("run_command", { command: "seq 1 5000; echo LAST" });
    expect(r.stdout).toMatch(/LAST\n$/);
    expect(r.outputTruncation.stdout).toMatchObject({ truncated: true, totalLines: 5001 });
    expect(r.outputTruncation.stdout.hint).toContain("job_log_search");
    // The full output is saved and searchable.
    const head = await callJson("job_log_search", { jobId: r.jobId, headLines: 2 });
    expect(head).toMatchObject({ logLines: 5001, output: "1\t1\n2\t2" });
  });

  it("keeps the job findable when the client disconnects mid-call", async () => {
    const abort = new AbortController();
    const request = fetch(url, {
      method: "POST",
      signal: abort.signal,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "run_command", arguments: { command: "sleep 1; echo survived" } },
      }),
    });
    // Headers arrive while the command still runs, so proxies never see a silent request.
    const started = Date.now();
    const res = await request;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(Date.now() - started).toBeLessThan(800);
    abort.abort();

    // The handler may still be resolving the cwd when headers flush; give it a moment to register the job.
    let lost: { jobId: string } | undefined;
    for (let i = 0; i < 50 && !lost; i++) {
      const { jobs } = await callJson("list_jobs");
      lost = jobs.find((j: { command: string }) => j.command.includes("survived"));
      if (!lost) await new Promise((r) => setTimeout(r, 20));
    }
    expect(lost).toBeDefined();
    expect(await callJson("job_output", { jobId: lost!.jobId })).toMatchObject({ status: "exited", output: "survived\n" });
  });

  it("writes and reads several files, reporting a bad one in place", async () => {
    const written = await call("write_files", {
      files: [
        { path: "a.txt", content: "A\n" },
        { path: "deep/b.txt", content: "B1\nB2\n" },
      ],
    });
    expect(written.text.split("\n")).toHaveLength(2);
    const read = await call("read_files", {
      files: [{ path: "a.txt" }, { path: "missing.txt" }, { path: "deep/b.txt", startLine: 2 }],
    });
    expect(read.isError).toBe(false);
    expect(read.text).toMatch(/1\tA/);
    expect(read.text).toMatch(/missing\.txt: Error: Not found/);
    expect(read.text).toMatch(/2\tB2/);
    expect(read.text).not.toContain("B1");
  });

  it("writes nothing when one path in a batch is refused", async () => {
    const r = await call("write_files", {
      files: [
        { path: "ok.txt", content: "x" },
        { path: "../escape.txt", content: "x" },
      ],
    });
    expect(r.isError).toBe(true);
    await expect(fs.access(path.join(root, "ok.txt"))).rejects.toThrow();
  });

  it("pages through a file over the read cap, including an oversized line", async () => {
    await fs.writeFile(path.join(root, "long.txt"), `${"x".repeat(5000)}\n${"y\n".repeat(900)}`);
    const first = await call("read_file", { path: "long.txt" });
    expect(first.text).toContain("line 1 was cut");
    expect(first.text).toContain("continue with startLine=2.");
    const second = await call("read_file", { path: "long.txt", startLine: 2 });
    expect(second.text).toContain("continue with startLine=502.");
  });

  it("accepts a write larger than the old 2 MB request limit", async () => {
    const content = `${"z".repeat(99)}\n`.repeat(50_000);
    expect((await call("write_files", { files: [{ path: "big.txt", content }] })).isError).toBe(false);
    expect((await fs.stat(path.join(root, "big.txt"))).size).toBe(5_000_000);
  });
});
