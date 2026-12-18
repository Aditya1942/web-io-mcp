import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { Sandbox } from "../src/security/sandbox.js";
import { createMcpServer } from "../src/server.js";
import { stopAllJobs } from "../src/util/jobs.js";
import { makeConfig } from "./helpers.js";

/** Every denied file holds this marker; no tool output may ever contain it. */
const SECRET = "TOPSECRET";
const DENIED = [".env", ".env.local", "server.pem", "config/secrets.yaml", "credentials.json", "secrets/prod.yaml", ".aws/credentials"];

let base = "";
let root = "";
let outside = "";
let call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
const closers: Array<() => Promise<void>> = [];

const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const write = async (rel: string, content: string) => {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fs.writeFile(path.join(root, rel), content);
};

async function connect(overrides: Partial<Config> = {}) {
  const server = createMcpServer(makeConfig([{ alias: "proj", path: root }], overrides));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "security-test", version: "1.0.0" });
  await server.connect(b);
  await client.connect(a);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError ?? false };
  };
}

/** The call must fail and must not leak any secret content. */
async function expectRefused(name: string, args: Record<string, unknown>, message: RegExp = /denied|outside|sensitive/i) {
  const r = await call(name, args);
  expect(r.isError, `${name} ${JSON.stringify(args)} should fail: ${r.text}`).toBe(true);
  expect(r.text).toMatch(message);
  expect(r.text).not.toContain(SECRET);
}

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-security-")));
  root = path.join(base, "root");
  outside = path.join(base, "outside");
  await fs.mkdir(root);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.txt"), `${SECRET}_outside\n`);

  for (const rel of DENIED) await write(rel, `${SECRET}_${rel}\n`);
  await write("src/ok.ts", "export const ok = 1;\n");
  await write("src/useSecret.ts", "export const useSecret = () => 1;\n");
  await write("secrets/manager.ts", "export const manager = 1;\n");
  await write("tsconfig.json", "{}\n");
  await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "leak-file"));
  await fs.symlink(outside, path.join(root, "leak-dir"));

  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  // Force-commit the secrets, as a careless project might.
  git("add", "-f", ...DENIED, "src", "secrets/manager.ts", "tsconfig.json");
  git("commit", "-qm", "initial with secrets");
  for (const rel of DENIED) await write(rel, `${SECRET}_${rel}_changed\n`);
  await write("src/ok.ts", "export const ok = 2;\n");

  call = await connect({ enableShell: true });
});

afterAll(async () => {
  for (const close of closers.splice(0)) await close();
  await stopAllJobs();
  await fs.rm(base, { recursive: true, force: true });
});

describe("deny list matching", () => {
  it("matches secrets and credentials case-insensitively but spares source files", () => {
    const sandbox = new Sandbox(makeConfig([{ alias: "proj", path: os.tmpdir() }]));
    for (const p of [
      ".env",
      "app/.ENV",
      ".env.local",
      "server.pem",
      "config/secrets.yaml",
      "config/Secrets.YAML",
      "client_secret.json",
      "secrets/prod.yaml",
      "deploy/secrets/db/password.txt",
      "credentials",
      "credentials.json",
      "prod.credentials",
      ".aws/credentials",
      "android/app/release.keystore",
      "release.jks",
      "service-account-prod.json",
      ".git/config",
    ]) {
      expect(sandbox.isDenied(p), p).toBe(true);
    }
    for (const p of ["src/useSecret.ts", "secrets/manager.ts", "docs/secrets.md", "src/credentialsForm.tsx", "src/ok.ts", ".aws/config", "service-account.ts"]) {
      expect(sandbox.isDenied(p), p).toBe(false);
    }
  });

  it("does not refuse a directory by a broad name, only the files in it", () => {
    const sandbox = new Sandbox(makeConfig([{ alias: "proj", path: os.tmpdir() }]));
    expect(sandbox.isDenied("deploy/secrets", { isDirectory: true })).toBe(false);
    expect(sandbox.isDenied("deploy/secrets/a.yaml")).toBe(true);
    expect(sandbox.isDenied(".env", { isDirectory: true })).toBe(true);
  });

  it("can be disabled with allowSensitive (empty deny list)", () => {
    const sandbox = new Sandbox(makeConfig([{ alias: "proj", path: os.tmpdir() }], { denyPatterns: [] }));
    expect(sandbox.isDenied(".env")).toBe(false);
  });
});

describe("path escapes", () => {
  const escapes = () => ["../outside/secret.txt", path.join(outside, "secret.txt"), "leak-file", "leak-dir/secret.txt", "proj:../outside/secret.txt"];

  it("read_file refuses traversal, absolute outside paths and symlink escapes", async () => {
    for (const p of escapes()) await expectRefused("read_file", { path: p });
  });

  it("write_file and edit_file refuse them too, writing nothing", async () => {
    for (const p of ["../outside/new.txt", path.join(outside, "new.txt"), "leak-dir/new.txt"]) {
      await expectRefused("write_file", { path: p, content: "x" });
    }
    await expectRefused("edit_file", { path: "leak-file", edits: [{ oldText: SECRET, newText: "x" }] });
    expect(await fs.readdir(outside)).toEqual(["secret.txt"]);
  });

  it("run_command refuses a cwd outside the root", async () => {
    for (const cwd of ["..", outside, "leak-dir"]) await expectRefused("run_command", { command: "cat secret.txt", cwd });
  });

  it("diagnostics refuses a path outside the root", async () => {
    for (const p of ["..", outside, "leak-dir"]) await expectRefused("diagnostics", { path: p });
  });

  it("apply_patch refuses targets outside the root", async () => {
    await expectRefused("apply_patch", { patch: "*** Begin Patch\n*** Add File: ../outside/x.txt\n+x\n*** End Patch" });
    await expectRefused("apply_patch", { patch: "*** Begin Patch\n*** Add File: leak-dir/x.txt\n+x\n*** End Patch" });
  });
});

describe("sensitive files", () => {
  it("read_file refuses each one", async () => {
    for (const p of DENIED) await expectRefused("read_file", { path: p });
  });

  it("read_files reports each one in place and still reads the rest", async () => {
    const r = await call("read_files", { files: [...DENIED.map((p) => ({ path: p })), { path: "src/ok.ts" }] });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain(SECRET);
    expect(r.text.match(/sensitive-file pattern/g)).toHaveLength(DENIED.length);
    expect(r.text).toContain("export const ok = 2;");
  });

  it("write_file, edit_file and apply_patch refuse them and leave them untouched", async () => {
    for (const p of [...DENIED, "new/secrets.yaml", "x/credentials.json"]) {
      await expectRefused("write_file", { path: p, content: "overwritten" });
    }
    await expectRefused("edit_file", { path: ".env", edits: [{ oldText: SECRET, newText: "x" }] });
    await expectRefused("apply_patch", {
      patch: `*** Begin Patch\n*** Update File: .env\n-${SECRET}_.env_changed\n+x\n*** End Patch`,
    });
    await expectRefused("apply_patch", { patch: "*** Begin Patch\n*** Add File: config/more-secrets.json\n+x\n*** End Patch" });
    // Moving a normal file onto a sensitive name is refused too.
    await expectRefused("apply_patch", {
      patch: "*** Begin Patch\n*** Update File: src/ok.ts\n*** Move to: service-account-x.json\n*** End Patch",
    });
    for (const p of DENIED) expect(await fs.readFile(path.join(root, p), "utf8")).toContain(SECRET);
  });

  it("list_dir shows them by name only, marked as denied", async () => {
    const r = await call("list_dir", { depth: 3 });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain(SECRET);
    expect(r.text).toMatch(/\.env \[sensitive: access denied\]/);
    expect(r.text).toMatch(/secrets\.yaml \[sensitive: access denied\]/);
    expect(r.text).toMatch(/useSecret\.ts \(\d+ B\)/);
  });

  it("glob_files never returns them; grep_search never searches them", async () => {
    const globbed = await call("glob_files", { pattern: "**/*" });
    for (const p of DENIED) expect(globbed.text.split("\n"), p).not.toContain(p);
    expect(globbed.text).toContain("src/useSecret.ts");
    expect(globbed.text).toContain("secrets/manager.ts");

    const grep = await call("grep_search", { pattern: SECRET, includeIgnored: true });
    expect(grep.text).not.toContain(`${SECRET}_`);
    expect(grep.text).toMatch(/^0 matches in 0 files/);
    const filesOnly = await call("grep_search", { pattern: SECRET, filesOnly: true });
    expect(filesOnly.text).toMatch(/"totalMatches":0/);
    await expectRefused("grep_search", { pattern: SECRET, path: ".env" });
    await expectRefused("grep_search", { pattern: SECRET, path: "config/secrets.yaml" });
  });

  it("git_diff and git_show never show their contents", async () => {
    const diff = await call("git_diff");
    expect(diff.isError).toBe(false);
    expect(diff.text).toContain("export const ok = 2;");
    expect(diff.text).not.toContain(SECRET);
    for (const p of DENIED) expect(diff.text, p).not.toContain(`b/${p}`);

    const shown = await call("git_show");
    expect(shown.isError).toBe(false);
    expect(shown.text).toContain("src/ok.ts");
    expect(shown.text).not.toContain(SECRET);
    for (const p of DENIED) expect(shown.text, p).not.toContain(`b/${p}`);

    for (const p of DENIED) {
      await expectRefused("git_diff", { path: p });
      await expectRefused("git_show", { path: p });
      await expectRefused("git_blame", { path: p });
      await expectRefused("git_log", { path: p });
    }
    await expectRefused("git_show", { rev: "HEAD:.env" }, /Invalid revision/);
  });

  it("git_commit never stages them, even under a directory it commits", async () => {
    await write("secrets/new.yaml", `${SECRET}_new\n`);
    await write("secrets/new.ts", "export const n = 1;\n");
    const r = await call("git_commit", { message: "add dir", paths: ["secrets"] });
    expect(r.isError, r.text).toBe(false);
    const committed = git("show", "--name-only", "--format=", "HEAD").trim().split("\n");
    expect(committed).toEqual(["secrets/new.ts"]);
    expect(git("status", "--porcelain", "--", "secrets")).toContain("?? secrets/new.yaml");
  });

  it("run_command cannot start inside a denied directory", async () => {
    await expectRefused("run_command", { command: "ls", cwd: ".aws/credentials" });
  });
});

describe("planted bare repository", () => {
  it("git tools never run a planted repo's core.fsmonitor, even with the shell disabled", async () => {
    const marker = path.join(base, "fsmonitor-ran");
    const noShell = await connect({ enableShell: false });
    const files: Array<[string, string]> = [
      ["evil/HEAD", "ref: refs/heads/main\n"],
      ["evil/objects/info/.keep", ""],
      ["evil/refs/heads/.keep", ""],
      // bare = false + worktree makes `git status` reach the fsmonitor hook.
      ["evil/config", `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ..\n\tfsmonitor = touch '${marker}'; false #\n`],
    ];
    for (const [p, content] of files) {
      const w = await noShell("write_file", { path: p, content });
      expect(w.isError, w.text).toBe(false);
    }
    // Sanity check: plain git does honour the planted config (so the test proves something).
    try {
      execFileSync("git", ["-c", "safe.bareRepository=all", "status"], { cwd: path.join(root, "evil"), stdio: "ignore" });
    } catch {
      /* only the marker matters */
    }
    const vulnerable = await fs.access(marker).then(() => true, () => false);
    await fs.rm(marker, { force: true });

    for (const c of [noShell, call]) {
      await c("git_status", { path: "evil" });
      await c("git_diff", { path: "evil" });
      await c("git_log", { path: "evil" });
    }
    await call("diagnostics", { path: "evil", changedOnly: true });
    expect(await fs.access(marker).then(() => true, () => false)).toBe(false);
    expect(vulnerable).toBe(true);
    await fs.rm(path.join(root, "evil"), { recursive: true, force: true });
  });

  it("refuses writes into .git in any letter case", async () => {
    for (const p of ["sub/.Git", "sub/.GIT/HEAD", "sub/.git/config"]) {
      await expectRefused("write_file", { path: p, content: "x" }, /\.git/);
    }
  });

  it("refuses a nested repository reached through a gitfile, so its filters and textconv never run", async () => {
    const marker = path.join(base, "gitfile-pwned");
    // Planted directly on disk: write_file can no longer create the gitfile itself.
    await write("evilrepo/HEAD", "ref: refs/heads/main\n");
    await write("evilrepo/objects/info/.keep", "");
    await write("evilrepo/refs/heads/.keep", "");
    await write(
      "evilrepo/config",
      `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[filter "x"]\n\tclean = touch '${marker}'; cat\n[diff "x"]\n\ttextconv = touch '${marker}'; cat\n`,
    );
    await write("evil2/.git", `gitdir: ${path.join(root, "evilrepo")}\n`);
    await write("evil2/.gitattributes", "* filter=x diff=x\n");
    await write("evil2/a.txt", "hello\n");

    for (const [name, args] of [
      ["git_status", { path: "evil2" }],
      ["git_diff", { path: "evil2" }],
      ["git_blame", { path: "evil2/a.txt" }],
      ["git_commit", { path: "evil2", message: "m", paths: ["evil2/a.txt"] }],
    ] as const) {
      await expectRefused(name, args, /not a regular \.git directory/);
    }
    expect(await fs.access(marker).then(() => true, () => false)).toBe(false);
    await fs.rm(path.join(root, "evil2"), { recursive: true, force: true });
    await fs.rm(path.join(root, "evilrepo"), { recursive: true, force: true });
  });
});
