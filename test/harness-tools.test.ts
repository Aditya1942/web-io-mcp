import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { createMcpServer } from "../src/server.js";
import { parseDiagnostics } from "../src/tools/diagnostics.js";
import { stopAllJobs } from "../src/util/jobs.js";
import { makeConfig } from "./helpers.js";

let root = "";
const closers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-harness-")));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await fs.rm(root, { recursive: true, force: true });
});
afterAll(stopAllJobs);

async function connect(overrides: Partial<Config> = {}, dir = root) {
  const server = createMcpServer(makeConfig([{ alias: "proj", path: dir }], overrides));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "harness-test", version: "1.0.0" });
  await server.connect(b);
  await client.connect(a);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: r.isError ?? false };
  };
}
const write = async (rel: string, content: string) => {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fs.writeFile(path.join(root, rel), content);
};
const read = (rel: string) => fs.readFile(path.join(root, rel), "utf8");
const exists = (rel: string) => fs.access(path.join(root, rel)).then(() => true, () => false);
const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");

describe("apply_patch", () => {
  it("updates, adds, moves and deletes in one call", async () => {
    await write("a.txt", "one\ntwo\nthree\nfour\nfive\n");
    await write("run.sh", "echo hi\n");
    await fs.chmod(path.join(root, "run.sh"), 0o755);
    await write("old.txt", "bye\n");
    const call = await connect({ allowDelete: true });
    const r = await call("apply_patch", {
      patch: patch(
        "*** Update File: a.txt", "@@", " one", "-two", "+TWO", "@@", " four", "+four and a half", "",
        "*** Add File: new/b.txt", "+hello", "+", "+world",
        "*** Update File: run.sh", "*** Move to: bin/run.sh", "-echo hi", "+echo hello",
        "*** Delete File: old.txt",
      ),
    });
    expect(r.text).toContain("Patch applied");
    expect(await read("a.txt")).toBe("one\nTWO\nthree\nfour\nfour and a half\nfive\n");
    expect(await read("new/b.txt")).toBe("hello\n\nworld\n");
    expect(await read("bin/run.sh")).toBe("echo hello\n");
    expect((await fs.stat(path.join(root, "bin/run.sh"))).mode & 0o777).toBe(0o755);
    expect(await exists("run.sh")).toBe(false);
    expect(await exists("old.txt")).toBe(false);
  });

  it("changes nothing when a later section fails", async () => {
    await write("a.txt", "one\n");
    await write("b.txt", "two\n");
    const call = await connect();
    const r = await call("apply_patch", {
      patch: patch("*** Update File: a.txt", "-one", "+ONE", "*** Update File: b.txt", "-missing", "+x"),
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/b\.txt, hunk 1: context not found/);
    expect(await read("a.txt")).toBe("one\n");
  });

  it("restores earlier files when a write fails midway", async () => {
    await write("a.txt", "one\n");
    await write("locked/b.txt", "two\n");
    await fs.chmod(path.join(root, "locked"), 0o555);
    const call = await connect();
    const r = await call("apply_patch", {
      patch: patch("*** Update File: a.txt", "-one", "+ONE", "*** Add File: c.txt", "+c", "*** Update File: locked/b.txt", "-two", "+TWO"),
    });
    await fs.chmod(path.join(root, "locked"), 0o755);
    expect(r.text).toContain("All files were restored");
    expect(await read("a.txt")).toBe("one\n");
    expect(await exists("c.txt")).toBe(false);
  });

  it("refuses an ambiguous hunk and resolves it with an anchor", async () => {
    await write("a.ts", "function a() {\n  return 1;\n}\nfunction b() {\n  return 1;\n}\n");
    const call = await connect();
    const bad = await call("apply_patch", { patch: patch("*** Update File: a.ts", "-  return 1;", "+  return 2;") });
    expect(bad.text).toMatch(/matches 2 places \(lines 2, 5\)/);
    await call("apply_patch", { patch: patch("*** Update File: a.ts", "@@ function b() {", "-  return 1;", "+  return 2;") });
    expect(await read("a.ts")).toBe("function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\n");
  });

  it("keeps CRLF endings and a missing final newline", async () => {
    await write("w.txt", "a\r\nb\r\nc");
    const call = await connect();
    await call("apply_patch", { patch: patch("*** Update File: w.txt", " a", "-b", "+B", "+B2", " c") });
    expect(await read("w.txt")).toBe("a\r\nB\r\nB2\r\nc");
  });

  it("refuses sensitive, outside, existing and delete-disabled targets", async () => {
    await write(".env", "S=1\n");
    await write("a.txt", "a\n");
    const call = await connect();
    for (const lines of [
      ["*** Update File: .env", "-S=1", "+S=2"],
      ["*** Add File: ../x.txt", "+x"],
      ["*** Add File: a.txt", "+x"],
      ["*** Delete File: a.txt"],
      ["*** Update File: a.txt", "*** Move to: .env"],
    ]) {
      expect((await call("apply_patch", { patch: patch(...lines) })).isError, lines.join()).toBe(true);
    }
    expect(await read("a.txt")).toBe("a\n");
    expect(await read(".env")).toBe("S=1\n");
  });
});

describe("git tools", () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  beforeEach(async () => {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    await write("a.txt", "one\ntwo\n");
    git("add", "a.txt");
    git("commit", "-qm", "first");
  });

  it("commits only the given paths, with deletions, and never a .env", async () => {
    await write("a.txt", "one\nTWO\n");
    await write("gone.txt", "x\n");
    git("add", "gone.txt");
    git("commit", "-qm", "add gone");
    await fs.rm(path.join(root, "gone.txt"));
    await write("staged.txt", "other work\n");
    git("add", "staged.txt");
    await write("sub/.env", "S=1\n");
    await write("sub/c.txt", "c\n");
    const call = await connect();
    const r = await call("git_commit", { message: "second", paths: ["a.txt", "gone.txt", "sub"] });
    expect(r.text).toMatch(/^Committed \w+ \(3 files\)/);
    expect(git("show", "--name-only", "--format=", "HEAD").trim().split("\n").sort()).toEqual(["a.txt", "gone.txt", "sub/c.txt"]);
    expect(git("status", "--short")).toBe("A  staged.txt\n?? sub/.env\n");

    expect((await call("git_commit", { message: "third" })).text).toMatch(/Committed/);
    expect((await call("git_commit", { message: "none", paths: ["."] })).text).toMatch(/Nothing to commit/);
  });

  it("refuses to commit a staged .env", async () => {
    await write(".env", "S=1\n");
    git("add", "-f", ".env");
    const call = await connect();
    expect((await call("git_commit", { message: "x" })).text).toMatch(/Refusing to commit staged sensitive files: \.env/);
  });

  it("runs hooks only when commands are enabled", async () => {
    await write(".git/hooks/pre-commit", "#!/bin/sh\necho hook says no\nexit 1\n");
    await fs.chmod(path.join(root, ".git/hooks/pre-commit"), 0o755);
    await write("a.txt", "changed\n");
    const withShell = await (await connect({ enableShell: true }))("git_commit", { message: "x", paths: ["a.txt"] });
    expect(withShell.isError).toBe(true);
    expect(withShell.text).toContain("hook says no");
    const without = await (await connect())("git_commit", { message: "x", paths: ["a.txt"] });
    expect(without.isError).toBe(false);
  });

  it("creates, lists and switches branches", async () => {
    const call = await connect();
    expect((await call("git_branch", { action: "create", name: "feat/x" })).text).toContain("switched to feat/x");
    expect((await call("git_branch")).text).toMatch(/\* feat\/x/);
    await call("git_branch", { action: "switch", name: "main" });
    expect(git("branch", "--show-current").trim()).toBe("main");
    expect((await call("git_branch", { action: "switch", name: "--detach" })).isError).toBe(true);
  });

  it("shows a commit without sensitive files, and blames lines", async () => {
    await write(".env", "TOPSECRET=1\n");
    await write("a.txt", "one\nTWO\n");
    git("add", "-f", ".");
    git("commit", "-qm", "leak");
    const call = await connect();
    const shown = await call("git_show");
    expect(shown.text).toContain("+TWO");
    expect(shown.text).not.toContain("TOPSECRET");
    for (const rev of ["HEAD:.env", "--output=x", "nope"]) {
      expect((await call("git_show", { rev })).isError, rev).toBe(true);
    }
    const blame = await call("git_blame", { path: "a.txt", startLine: 2, endLine: 2 });
    expect(blame.text).toMatch(/Test .*TWO/);
    expect(blame.text).not.toContain("one");
    expect((await call("git_blame", { path: ".env" })).isError).toBe(true);
  });

  it("refuses to change a repository whose top level is above the root", async () => {
    await write("sub/c.txt", "c\n");
    const call = await connect({}, path.join(root, "sub"));
    expect((await call("git_commit", { message: "x", paths: ["c.txt"] })).text).toMatch(/outside the allowed roots/);
  });

  it("offers no writing tools in read-only mode", async () => {
    const call = await connect({ readOnly: true });
    for (const tool of ["git_commit", "apply_patch"]) expect((await call(tool, {})).text).toMatch(/not found/);
    expect((await call("git_branch", { action: "create", name: "x" })).isError).toBe(true);
    expect((await call("git_branch")).text).toContain("main");
  });
});

describe("diagnostics", () => {
  const linkModules = () => fs.symlink(path.resolve("node_modules"), path.join(root, "node_modules"));

  it("reports tsc errors, limits them to a path, and reports clean", async () => {
    await linkModules();
    await write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true }, include: ["src"] }));
    await write("src/bad.ts", 'export const ok = 1;\nexport const n: number = "x";\n');
    await write("src/good.ts", "export const g = 1;\n");
    const call = await connect({ enableShell: true });
    const r = JSON.parse((await call("diagnostics")).text);
    expect(r).toMatchObject({ checker: "tsc", clean: false, errors: 1 });
    expect(r.diagnostics[0]).toMatchObject({ file: "proj:src/bad.ts", line: 2, severity: "error", code: "TS2322" });
    expect(JSON.parse((await call("diagnostics", { path: "src/good.ts" })).text)).toMatchObject({ clean: true, outsidePath: 1 });
    await write("src/bad.ts", "export {};\n");
    expect(JSON.parse((await call("diagnostics")).text)).toMatchObject({ clean: true, errors: 0 });
  });

  it("checks referenced projects of a solution-style tsconfig", async () => {
    await linkModules();
    await write("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./app" }] }));
    await write("app/tsconfig.json", JSON.stringify({ compilerOptions: { composite: true, strict: true, types: [] } }));
    await write("app/bad.ts", 'export const n: number = "x";\n');
    const call = await connect({ enableShell: true });
    const r = JSON.parse((await call("diagnostics")).text);
    expect(r).toMatchObject({ clean: false, errors: 1 });
    expect(r.diagnostics[0].file).toBe("proj:app/bad.ts");
  });

  it("does not call a broken checker clean, and hands back a slow one", async () => {
    await write("gradlew", "#!/bin/sh\necho 'FAILURE: no such task'\nexit 1\n");
    await fs.chmod(path.join(root, "gradlew"), 0o755);
    const call = await connect({ enableShell: true, callTimeoutMs: 1000 });
    const broken = JSON.parse((await call("diagnostics")).text);
    expect(broken).toMatchObject({ clean: false });
    expect(broken.rawOutput).toContain("no such task");

    // Reports an error only when asked for the module's own task.
    await write(
      "gradlew",
      `#!/bin/sh\nsleep 1.5\n[ "$1" = ":feature:chat:compileDebugKotlin" ] && echo "e: file://${root}/feature/chat/A.kt:3:7 Unresolved reference 'x'."\nexit 1\n`,
    );
    await write("feature/chat/build.gradle.kts", "");
    const slow = JSON.parse((await call("diagnostics", { path: "feature/chat" })).text);
    expect(slow.status).toBe("running");
    const done = JSON.parse((await call("diagnostics", { jobId: slow.jobId })).text);
    expect(done.diagnostics).toEqual([
      { file: "proj:feature/chat/A.kt", line: 3, column: 7, severity: "error", message: "Unresolved reference 'x'." },
    ]);
  });

  it("is absent without command execution and respects the allowlist", async () => {
    await write("go.mod", "module x\n");
    expect((await (await connect())("diagnostics")).text).toMatch(/not found/);
    const limited = await connect({ enableShell: true, shellAllowedCommands: ["npm test"] });
    expect((await limited("diagnostics")).text).toMatch(/not in the command allowlist/);
  });

  it("parses ESLint JSON", () => {
    const out = JSON.stringify([
      { filePath: "/p/a.js", messages: [{ line: 2, column: 3, severity: 2, ruleId: "no-undef", message: "x is not defined" }] },
    ]);
    expect(parseDiagnostics("eslint", out, "")).toEqual([
      { file: "/p/a.js", line: 2, column: 3, severity: "error", code: "no-undef", message: "x is not defined" },
    ]);
  });

  it.each([
    ["ruff", "a.py:1:8: F401 [*] `os` imported but unused", { file: "a.py", line: 1, column: 8, code: "F401" }],
    ["mypy", 'a.py:3:5: error: Name "x" is not defined  [name-defined]', { file: "a.py", line: 3, column: 5 }],
    ["cargo", "src/main.rs:2:5: error[E0308]: mismatched types", { file: "src/main.rs", line: 2, code: "E0308" }],
    ["cargo", "src/main.rs:2:9: warning: unused variable: `x`", { severity: "warning" }],
    ["go", "vet: ./main.go:4:2: undefined: foo", { file: "./main.go", line: 4, message: "undefined: foo" }],
    ["gradle", "/p/src/A.java:5: error: ';' expected", { file: "/p/src/A.java", line: 5 }],
    ["gradle", "w: file:///p/My%20App/A.kt:10:5 Deprecated", { file: "/p/My App/A.kt", line: 10, severity: "warning" }],
  ] as const)("parses %s: %s", (checker, line, expected) => {
    expect(parseDiagnostics(checker, `noise\n${line}\nFound 1 error.`, "")).toEqual([expect.objectContaining(expected)]);
  });
});
