import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { createMcpServer } from "../src/server.js";
import { filterDiagnostics, parseGitStatusZ, summarizeDiagnostics, type Diagnostic } from "../src/tools/diagnostics.js";
import { stripAnsi } from "../src/util/format.js";
import { configureJobLogs, jobLogDir, startJob, stopAllJobs, sweepJobLogs } from "../src/util/jobs.js";
import { searchLogFile } from "../src/tools/shell.js";
import { makeConfig } from "./helpers.js";

let root = "";
let logDir = "";
const closers: Array<() => Promise<void>> = [];

beforeAll(async () => {
  // A private log directory, so TTL sweeps here never touch other test files' logs.
  logDir = await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-joblogs-"));
  configureJobLogs({ dir: logDir });
});
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-refactor-")));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await fs.rm(root, { recursive: true, force: true });
});
afterAll(async () => {
  await stopAllJobs();
  await fs.rm(logDir, { recursive: true, force: true });
});

async function connect(overrides: Partial<Config> = {}) {
  const server = createMcpServer(makeConfig([{ alias: "proj", path: root }], overrides));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "refactor-test", version: "1.0.0" });
  await server.connect(b);
  await client.connect(a);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: r.isError ?? false };
  };
  const json = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(name, args);
    if (r.isError) throw new Error(r.text);
    return JSON.parse(r.text);
  };
  return { call, json };
}
const write = async (rel: string, content: string | Buffer) => {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fs.writeFile(path.join(root, rel), content);
};
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
async function waitUntilDead(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isAlive(pid);
}

describe("read_file / read_files", () => {
  it("describes a binary file instead of dumping it", async () => {
    await write("img.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2, 3]));
    await write("a.txt", "hello\n");
    const { call } = await connect();
    const r = await call("read_file", { path: "img.bin" });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ path: "proj:img.bin", binary: true, sizeBytes: 9 });

    const many = await call("read_files", { files: [{ path: "img.bin" }, { path: "a.txt" }] });
    expect(many.isError).toBe(false);
    expect(many.text).toContain('"binary":true');
    expect(many.text).toContain("1\thello");
  });

  it("ends a capped read with totalLines, nextStartLine and a hint", async () => {
    await write("big.txt", Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    const { call } = await connect({ maxReadBytes: 1000 });
    const first = await call("read_file", { path: "big.txt" });
    const metaLine = first.text.split("\n").find((l) => l.startsWith("[truncated] "))!;
    const meta = JSON.parse(metaLine.slice("[truncated] ".length));
    expect(meta).toMatchObject({ truncated: true, totalLines: 300, hint: `Call read_file with startLine=${meta.nextStartLine} to continue.` });
    expect(meta.nextStartLine).toBe(meta.shownLines + 1);

    const next = await call("read_file", { path: "big.txt", startLine: meta.nextStartLine });
    expect(next.text).toContain(`${meta.nextStartLine}\tline ${meta.nextStartLine}`);

    // A per-call maxBytes lowers the cap.
    const small = await call("read_file", { path: "big.txt", maxBytes: 300 });
    expect(small.text).toMatch(/"nextStartLine":\d+/);
    expect(small.text.length).toBeLessThan(first.text.length);
  });
});

describe("grep_search", () => {
  it("returns totals past maxResults and a filesOnly listing with counts", async () => {
    await write("a.txt", "needle 1\nneedle 2\nhay\nneedle 3\n");
    await write("sub/b.txt", "needle 4\n");
    await write("c.txt", "nothing\n");
    const { call } = await connect();

    const capped = await call("grep_search", { pattern: "needle", maxResults: 2 });
    const totals = JSON.parse(capped.text.split("\n")[1]!);
    expect(totals).toEqual({ totalMatches: 4, matchingFiles: 2 });
    expect(capped.text).toMatch(/^4 matches in 2 files/);
    expect(capped.text).toContain("showing first 2");
    expect(capped.text.match(/: needle/g)).toHaveLength(2);

    const files = await call("grep_search", { pattern: "needle", filesOnly: true });
    expect(files.text).toContain("a.txt (3)");
    expect(files.text).toContain("sub/b.txt (1)");
    expect(files.text).not.toContain("needle 1");
    expect(JSON.parse(files.text.split("\n")[1]!)).toEqual({ totalMatches: 4, matchingFiles: 2 });
  });

  it("the Node fallback runs a regex off the main thread, so a backtracking pattern times out", async () => {
    await write("a.txt", `${"a".repeat(40)}!\nneedle 1\nneedle 22\n`);
    const { call } = await connect({ callTimeoutMs: 1500 });
    process.env.MCP_DISABLE_RIPGREP = "true";
    try {
      const ok = await call("grep_search", { pattern: "needle \\d+", literal: false });
      expect(ok.text).toMatch(/^2 matches in 1 file/);

      let maxLag = 0;
      let last = Date.now();
      const tick = setInterval(() => {
        maxLag = Math.max(maxLag, Date.now() - last);
        last = Date.now();
      }, 20);
      const slow = await call("grep_search", { pattern: "(a+)+$", literal: false });
      clearInterval(tick);
      expect(slow.isError).toBe(true);
      expect(slow.text).toMatch(/timed out after 1\.5s/);
      expect(maxLag).toBeLessThan(500);
    } finally {
      delete process.env.MCP_DISABLE_RIPGREP;
    }
  });
});

describe("diagnostics changedOnly", () => {
  it("parses git status -z, filters to changed files and summarizes", () => {
    const status = [" M src/b.ts", "?? new/c.ts", "R  moved.ts", "old.ts", " D gone.ts", "A  added.ts", ""].join("\0");
    expect(parseGitStatusZ(status)).toEqual(["src/b.ts", "new/c.ts", "moved.ts", "added.ts"]);
    // A work-tree rename or copy (Y = R/C) is also followed by the original path.
    const worktree = [" R wt-new.ts", "wt-old.ts", " C copy.ts", "src.ts", " M after.ts", ""].join("\0");
    expect(parseGitStatusZ(worktree)).toEqual(["wt-new.ts", "copy.ts", "after.ts"]);

    const diags: Diagnostic[] = [
      { file: "src/a.ts", line: 1, severity: "error", message: "a" },
      { file: "src/b.ts", line: 1, severity: "error", message: "b1" },
      { file: "src/b.ts", line: 2, severity: "warning", message: "b2" },
      { file: "/elsewhere/x.ts", line: 1, severity: "error", message: "x" },
    ];
    const r = filterDiagnostics(diags, "/p", "/p", new Set(["/p/src/b.ts"]));
    expect(r.kept.map((d) => d.message)).toEqual(["b1", "b2"]);
    expect(r).toMatchObject({ outsidePath: 1, unchanged: 1 });
    expect(summarizeDiagnostics(r.kept)).toEqual({
      errorCount: 1,
      warningCount: 1,
      byFile: { "src/b.ts": { errors: 1, warnings: 1 } },
    });
  });

  it("reports only modified and untracked files, with a summary", async () => {
    await write(
      "gradlew",
      [
        "#!/bin/sh",
        `echo "e: file://${root}/A.kt:1:1 error in committed file"`,
        `echo "e: file://${root}/B.kt:2:3 error in modified file"`,
        `echo "w: file://${root}/B.kt:4:1 warning in modified file"`,
        `echo "e: file://${root}/C.kt:5:1 error in untracked file"`,
        "exit 1",
        "",
      ].join("\n"),
    );
    await fs.chmod(path.join(root, "gradlew"), 0o755);
    await write("A.kt", "a\n");
    await write("B.kt", "b\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    git("add", ".");
    git("commit", "-qm", "init");
    await write("B.kt", "b changed\n");
    await write("C.kt", "c\n");

    const { json } = await connect({ enableShell: true });
    const all = await json("diagnostics");
    expect(all).toMatchObject({ errors: 3, warnings: 1 });
    expect(all.summary.byFile["proj:A.kt"]).toEqual({ errors: 1, warnings: 0 });
    expect(all.summary.errorCount).toBe(all.errors);

    const changed = await json("diagnostics", { changedOnly: true });
    expect(changed).toMatchObject({ changedOnly: true, changedFiles: 2, errors: 2, warnings: 1, unchangedFiles: 1, clean: false });
    expect(changed.summary.byFile).toEqual({ "proj:B.kt": { errors: 1, warnings: 1 }, "proj:C.kt": { errors: 1, warnings: 0 } });

    // changedFiles counts only files inside the requested path.
    await write("sub/D.kt", "d\n");
    expect(await json("diagnostics", { changedOnly: true, path: "sub" })).toMatchObject({ changedFiles: 1 });
    expect(changed.diagnostics.map((d: { file: string }) => d.file).sort()).toEqual(["proj:B.kt", "proj:B.kt", "proj:C.kt"]);
  });

  it("returns the normal result shape when no changed file applies", async () => {
    await write("pyproject.toml", "[tool.ruff]\n");
    await write("a.py", "x = 1\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    git("add", ".");
    git("commit", "-qm", "init");
    await write("notes.md", "changed\n");
    const { json } = await connect({ enableShell: true });
    const r = await json("diagnostics", { changedOnly: true, checker: "ruff" });
    expect(Object.keys(r).sort()).toEqual(
      ["available", "changedFiles", "changedOnly", "checker", "clean", "diagnostics", "errors", "note", "outsidePath", "summary", "truncated", "unchangedFiles", "warnings"].sort(),
    );
    expect(r).toMatchObject({ clean: true, changedFiles: 1, errors: 0, summary: { errorCount: 0, warningCount: 0, byFile: {} } });
  });

  it("refuses changedOnly outside a git repository", async () => {
    await write("go.mod", "module x\n");
    const { call } = await connect({ enableShell: true });
    const r = await call("diagnostics", { changedOnly: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/git repository/);
  });
});

describe("ANSI stripping", () => {
  it("strips escape codes from command output", async () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m \u001b]0;title\u0007ok")).toBe("red ok");
    const { json } = await connect({ enableShell: true });
    const r = await json("run_command", { command: "printf '\\033[1;31mred\\033[0m\\n'; printf '\\033[33mwarn\\033[0m\\n' >&2" });
    expect(r).toMatchObject({ stdout: "red\n", stderr: "warn\n" });
    expect((await json("job_output", { jobId: r.jobId })).output).toBe("red\nwarn\n");
    const searched = await json("job_log_search", { jobId: r.jobId, pattern: "red" });
    expect(searched.output).toBe("1: red");
  });
});

describe("run_command / job_output budgets", () => {
  it("keeps a head and the tail, and maxBytes counts UTF-8 bytes", async () => {
    const { json } = await connect({ enableShell: true });
    const r = await json("run_command", { command: "echo FIRST; seq 1 20000; echo LAST", maxBytes: 2048 });
    expect(r.stdout.startsWith("FIRST\n")).toBe(true);
    expect(r.stdout).toMatch(/LAST\n?$/);
    expect(r.stdout).toMatch(/bytes omitted/);
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(2048 + 64);

    const wide = await json("run_command", { command: "for i in $(seq 1 400); do printf 'é'; done" });
    const out = await json("job_output", { jobId: wide.jobId, offset: 0, maxBytes: 256 });
    expect(Buffer.byteLength(out.output)).toBeLessThanOrEqual(256);
    expect(out.output).toBe("é".repeat(128));
    expect(out).toMatchObject({ offset: 0, nextOffset: 128, hasMore: true });
  });
});

describe("job logs", () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}${i % 10 === 4 ? " ERROR a.c" : ""}`);
  const script = `for i in $(seq 1 50); do if [ $((i % 10)) -eq 5 ]; then echo "line $i ERROR a.c"; else echo "line $i"; fi; done; echo "to stderr" >&2`;

  it("saves the full output to a private log file", async () => {
    const { json } = await connect({ enableShell: true });
    const r = await json("run_command", { command: script });
    expect(r.status).toBe("exited");
    const file = path.join(jobLogDir(), `${r.jobId}.log`);
    const st = await fs.stat(file);
    expect(st.mode & 0o777).toBe(0o600);
    expect(((await fs.stat(jobLogDir())).mode & 0o777)).toBe(0o700);
    expect(await fs.readFile(file, "utf8")).toBe(`${lines.join("\n")}\nto stderr\n`);
    expect(r.logBytes).toBe(st.size);
    expect(JSON.stringify(r)).not.toContain(jobLogDir());
  });

  it("searches it literally, by regex, with context, head and tail", async () => {
    const { call, json } = await connect({ enableShell: true });
    const { jobId } = await json("run_command", { command: script });

    const literal = await json("job_log_search", { jobId, pattern: "a.c" });
    expect(literal).toMatchObject({ logLines: 51, totalMatches: 5 });
    expect(literal.output.split("\n")[0]).toBe("5: line 5 ERROR a.c");
    expect((await json("job_log_search", { jobId, pattern: "a+c" })).totalMatches).toBe(0);

    const regex = await json("job_log_search", { jobId, pattern: "^line [0-9]5 ", regex: true });
    expect(regex.totalMatches).toBe(4);
    expect((await json("job_log_search", { jobId, pattern: "error", ignoreCase: true })).totalMatches).toBe(5);
    expect((await json("job_log_search", { jobId, pattern: "error" })).totalMatches).toBe(0);

    const ctx = await json("job_log_search", { jobId, pattern: "line 15 ", contextLines: 1 });
    expect(ctx.output).toBe("14- line 14\n15: line 15 ERROR a.c\n16- line 16");
    const two = await json("job_log_search", { jobId, pattern: "ERROR", contextLines: 1 });
    expect(two.output.split("\n").slice(0, 4)).toEqual(["4- line 4", "5: line 5 ERROR a.c", "6- line 6", "--"]);

    expect((await json("job_log_search", { jobId, headLines: 2 })).output).toBe("1\tline 1\n2\tline 2");
    expect((await json("job_log_search", { jobId, tailLines: 2 })).output).toBe("50\tline 50\n51\tto stderr");
    expect((await json("job_log_search", { jobId, headLines: 1, tailLines: 1 })).output).toBe("1\tline 1\n--\n51\tto stderr");
    // Default without pattern or slice: the last 100 lines.
    expect((await json("job_log_search", { jobId })).output.split("\n")).toHaveLength(51);

    const big = await json("run_command", { command: "seq 1 3000" });
    const capped = await json("job_log_search", { jobId: big.jobId, pattern: "1", maxBytes: 1024 });
    expect(capped).toMatchObject({ logLines: 3000, totalMatches: 1542, truncated: true });
    expect(Buffer.byteLength(capped.output)).toBeLessThanOrEqual(1024);
    expect(capped.hint).toMatch(/maxBytes/);

    expect((await call("job_log_search", { jobId, pattern: "(", regex: true })).text).toMatch(/Invalid regular expression/);
    expect((await call("job_log_search", { jobId, pattern: "x".repeat(501) })).isError).toBe(true);
    expect((await call("job_log_search", { jobId, pattern: "x", tailLines: 3 })).text).toMatch(/either pattern or/);
    expect((await call("job_log_search", { jobId: "job_00000000" })).text).toMatch(/No saved log/);
  });

  it("works while the job is still running", async () => {
    const { json } = await connect({ enableShell: true });
    const r = await json("run_command", { command: "echo early; sleep 30", waitMs: 300 });
    expect(r.status).toBe("running");
    expect((await json("job_log_search", { jobId: r.jobId, pattern: "early" })).totalMatches).toBe(1);
    await json("stop_job", { jobId: r.jobId });
  });

  it("deletes a finished job's log after its TTL", async () => {
    const { call, json } = await connect({ enableShell: true, jobLogTtlMs: 300 });
    const r = await json("run_command", { command: "echo bye" });
    const file = path.join(jobLogDir(), `${r.jobId}.log`);
    await fs.access(file);
    await new Promise((res) => setTimeout(res, 700));
    await expect(fs.access(file)).rejects.toThrow();
    expect((await call("job_log_search", { jobId: r.jobId })).text).toMatch(/expired/);
    expect((await json("list_jobs")).jobs.find((j: { jobId: string }) => j.jobId === r.jobId)).toMatchObject({ logExpired: true });
  });

  it("regex search cannot freeze the event loop (ReDoS)", async () => {
    const file = path.join(root, "redos.log");
    await fs.writeFile(file, `${"a".repeat(40)}!\nok\n`);
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 20);
    const started = Date.now();
    await expect(searchLogFile(file, { pattern: "(a+)+$", regex: true, maxBytes: 4096, regexTimeoutMs: 500 })).rejects.toThrow(/timed out/);
    clearInterval(ticker);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(ticks).toBeGreaterThan(5); // the event loop kept running meanwhile
    // A sane regex still works, and lines are capped for regexes.
    const ok = await searchLogFile(file, { pattern: "^ok$", regex: true, maxBytes: 4096 });
    expect(ok).toMatchObject({ totalMatches: 1, logLines: 2 });
  });

  it("returns the real tail even when the read stops at the deadline", async () => {
    const file = path.join(root, "long.log");
    await fs.writeFile(file, Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    const full = await searchLogFile(file, { tailLines: 3, maxBytes: 4096 });
    expect(full.output.text).toBe("4998\tline 4998\n4999\tline 4999\n5000\tline 5000");
    const cut = await searchLogFile(file, { tailLines: 2, maxBytes: 4096, deadline: Date.now() - 1 });
    expect(cut).toMatchObject({ incomplete: true, tailFromEnd: true });
    expect(cut.output.text).toBe("-2\tline 4999\n-1\tline 5000");
  });

  it("deletes the log of a job whose spawn failed", async () => {
    const before = new Set(await fs.readdir(jobLogDir()));
    await expect(
      startJob({ file: "/nonexistent/binary", args: [], shell: false, cwd: root, cwdDisplay: "proj:", command: "x", timeoutMs: 5000 }),
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 100));
    expect((await fs.readdir(jobLogDir())).filter((n) => !before.has(n))).toEqual([]);
  });

  it("keeps logs in a per-process directory and sweeps only dead processes' old ones", async () => {
    configureJobLogs({ ttlMs: 60_000 });
    const base = path.dirname(jobLogDir());
    expect(path.basename(jobLogDir())).toMatch(new RegExp(`^${process.pid}-\\d+$`));
    const old = new Date(Date.now() - 120_000);
    const dead = path.join(base, "999999-1"); // a pid that does not exist
    const live = path.join(base, `${process.ppid}-1`); // the parent is alive
    for (const dir of [dead, live]) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "job_00000001.log"), "x");
      await fs.utimes(path.join(dir, "job_00000001.log"), old, old);
      await fs.utimes(dir, old, old);
    }
    const youngDead = path.join(base, "999998-1");
    await fs.mkdir(youngDead, { recursive: true });
    await fs.writeFile(path.join(youngDead, "job_00000002.log"), "x");

    expect(await sweepJobLogs()).toBe(1);
    await expect(fs.access(dead)).rejects.toThrow();
    await fs.access(live);
    await fs.access(youngDead);
    await fs.rm(live, { recursive: true, force: true });
    await fs.rm(youngDead, { recursive: true, force: true });
  });

  it("sweeps stale log files left by earlier runs", async () => {
    configureJobLogs({ ttlMs: 60_000 });
    const stale = path.join(jobLogDir(), "job_deadbeef.log");
    const fresh = path.join(jobLogDir(), "job_cafebabe.log");
    const other = path.join(jobLogDir(), "notes.txt");
    for (const f of [stale, fresh, other]) await fs.writeFile(f, "x");
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(stale, old, old);
    await fs.utimes(other, old, old);
    expect(await sweepJobLogs()).toBe(1);
    await expect(fs.access(stale)).rejects.toThrow();
    await fs.access(fresh);
    await fs.access(other);
  });
});

describe("process-group cleanup", () => {
  it("kills a background grandchild when a job times out", async () => {
    const { json } = await connect({ enableShell: true });
    const r = await json("run_command", { command: "sleep 300 & echo $! > pid; wait", timeoutMs: 500 });
    expect(r).toMatchObject({ status: "timed_out", timedOut: true });
    const pid = Number(await fs.readFile(path.join(root, "pid"), "utf8"));
    expect(await waitUntilDead(pid, 3000)).toBe(true);
  });

  it("kills every process of a stopped job", async () => {
    const { json } = await connect({ enableShell: true });
    const r = await json("run_command", { command: "sleep 300 & echo $! > pid; sleep 300 & wait", waitMs: 300 });
    expect(r.status).toBe("running");
    const pid = Number(await fs.readFile(path.join(root, "pid"), "utf8"));
    expect(isAlive(pid)).toBe(true);
    expect(await json("stop_job", { jobId: r.jobId })).toMatchObject({ status: "stopped" });
    expect(await waitUntilDead(pid, 3000)).toBe(true);
  });

  it("force-kills a grandchild that ignores SIGTERM and released the pipes", async () => {
    const { json } = await connect({ enableShell: true });
    const r = await json("run_command", {
      command: `sh -c "trap '' TERM; sleep 300; :" >/dev/null 2>&1 & echo $! > pid; wait`,
      timeoutMs: 500,
    });
    expect(r.status).toBe("timed_out");
    const pid = Number(await fs.readFile(path.join(root, "pid"), "utf8"));
    expect(await waitUntilDead(pid, 5000)).toBe(true);
  }, 10_000);
});
