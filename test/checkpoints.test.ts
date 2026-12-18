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
import { diffHeaderPaths, filterDiffSections, registerCheckpointTools } from "../src/tools/checkpoints.js";
import { ensureGitExclude } from "../src/util/git-exclude.js";
import { makeConfig } from "./helpers.js";

let root = "";
let outside = "";
const closers: Array<() => Promise<void>> = [];

const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const write = async (rel: string, content: string) => {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fs.writeFile(path.join(root, rel), content);
};
const read = (rel: string) => fs.readFile(path.join(root, rel), "utf8");
const exists = (rel: string) => fs.access(path.join(root, rel)).then(() => true, () => false);

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-checkpoints-")));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-checkpoints-out-")));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  await write("a.txt", "a1\n");
  await write("b.txt", "b1\n");
  await write(".gitignore", "ignored.log\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

async function connect(overrides: Partial<Config> = {}) {
  const config = makeConfig([{ alias: "proj", path: root }], overrides);
  const server = new McpServer({ name: "t", version: "1" }, { capabilities: { tools: {} } });
  registerCheckpointTools({ server, config, sandbox: new Sandbox(config) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "checkpoint-test", version: "1.0.0" });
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

function repoState() {
  return {
    status: git("status", "--porcelain", "--untracked-files=all"),
    stash: git("stash", "list"),
    head: git("rev-parse", "HEAD"),
    branch: git("symbolic-ref", "HEAD"),
    index: git("ls-files", "--stage"),
    staged: git("diff", "--cached", "--name-only"),
  };
}

describe("checkpoint_create / list", () => {
  it("captures modified and untracked files without changing repository state", async () => {
    await write("a.txt", "a2\n");
    await write("new.txt", "new1\n");
    await write("ignored.log", "x\n");
    await write(".env", "SECRET=1\n");
    git("add", "b.txt");
    const before = repoState();
    const call = await connect();
    const r = await call("checkpoint_create", { label: "first" });
    expect(r.isError).toBe(false);
    expect(repoState()).toEqual(before);

    const sha = git("rev-parse", `refs/agent-checkpoints/${r.json.id}`).trim();
    expect(git("show", `${sha}:a.txt`)).toBe("a2\n");
    expect(git("show", `${sha}:new.txt`)).toBe("new1\n");
    expect(git("ls-tree", "-r", "--name-only", sha)).not.toContain("ignored.log");
    expect(git("ls-tree", "-r", "--name-only", sha)).not.toContain(".env");
    expect(r.json.changedFiles.sort()).toEqual(["a.txt", "new.txt"]);

    const list = await call("checkpoint_list");
    expect(list.json.checkpoints[0]).toMatchObject({ id: r.json.id, label: "first", branch: "main", changedFileCount: 2 });
  });

  it("still checkpoints a clean tree and lists newest first", async () => {
    const call = await connect();
    const first = await call("checkpoint_create", {});
    expect(first.json.note).toMatch(/matches HEAD/);
    const second = await call("checkpoint_create", { label: "two" });
    const list = await call("checkpoint_list");
    expect(list.json.checkpoints.map((c: { id: string }) => c.id)).toEqual([second.json.id, first.json.id]);
  });

  it("works in a repository without commits", async () => {
    await fs.rm(path.join(root, ".git"), { recursive: true, force: true });
    git("init", "-q");
    const call = await connect();
    const cp = await call("checkpoint_create", {});
    expect(cp.isError).toBe(false);
    await write("a.txt", "changed\n");
    await call("checkpoint_restore", { checkpointId: cp.json.id });
    expect(await read("a.txt")).toBe("a1\n");
  });

  it("errors clearly outside a git repository", async () => {
    await fs.rm(path.join(root, ".git"), { recursive: true, force: true });
    const call = await connect();
    const r = await call("checkpoint_create", {});
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not a git repository/i);
  });
});

describe("checkpoint_restore", () => {
  it("previews with dryRun, then restores and creates a safety checkpoint", async () => {
    await write("a.txt", "a2\n");
    await write("new.txt", "new1\n");
    const call = await connect();
    const cp = await call("checkpoint_create", { label: "good" });

    await write("a.txt", "a3 broken\n");
    await write("new.txt", "new2\n");
    await write("later.txt", "created later\n");
    git("add", "later.txt");
    const indexBefore = git("ls-files", "--stage");

    const dry = await call("checkpoint_restore", { checkpointId: cp.json.id, dryRun: true });
    expect(dry.isError).toBe(false);
    expect(dry.json.diff).toContain("-a3 broken");
    expect(dry.json.diff).toContain("+a2");
    expect(dry.json.wouldRestore.sort()).toEqual(["a.txt", "new.txt"]);
    expect(dry.json.addedSinceCheckpoint).toEqual(["later.txt"]);
    expect(await read("a.txt")).toBe("a3 broken\n");

    const r = await call("checkpoint_restore", { checkpointId: cp.json.id });
    expect(r.isError).toBe(false);
    expect(await read("a.txt")).toBe("a2\n");
    expect(await read("new.txt")).toBe("new1\n");
    expect(await read("later.txt")).toBe("created later\n");
    expect(r.json.addedSinceCheckpoint).toEqual(["later.txt"]);
    expect(git("ls-files", "--stage")).toBe(indexBefore);

    const list = await call("checkpoint_list");
    const safety = list.json.checkpoints.find((c: { id: string }) => c.id === r.json.safetyCheckpointId);
    expect(safety.label).toBe(`auto: before restore ${cp.json.id}`);
    const safetySha = git("rev-parse", `refs/agent-checkpoints/${safety.id}`).trim();
    expect(git("show", `${safetySha}:a.txt`)).toBe("a3 broken\n");
  });

  it("restores only the given paths and never writes sensitive files", async () => {
    await write("a.txt", "a2\n");
    await write("b.txt", "b2\n");
    const call = await connect();
    const cp = await call("checkpoint_create", {});
    await write("a.txt", "a3\n");
    await write("b.txt", "b3\n");
    const r = await call("checkpoint_restore", { checkpointId: cp.json.id, paths: ["a.txt"] });
    expect(r.json.restored).toEqual(["a.txt"]);
    expect(await read("a.txt")).toBe("a2\n");
    expect(await read("b.txt")).toBe("b3\n");
    expect((await call("checkpoint_restore", { checkpointId: cp.json.id, paths: [".env"] })).isError).toBe(true);
  });

  it("rejects unknown ids", async () => {
    const call = await connect();
    expect((await call("checkpoint_restore", { checkpointId: "cp-nope" })).text).toMatch(/Unknown checkpoint/);
  });
});

describe("git_restore", () => {
  it("restores only the given path and unstages with staged=true", async () => {
    await write("a.txt", "a2\n");
    await write("b.txt", "b2\n");
    const call = await connect();
    const r = await call("git_restore", { paths: ["a.txt"] });
    expect(r.isError).toBe(false);
    expect(await read("a.txt")).toBe("a1\n");
    expect(await read("b.txt")).toBe("b2\n");

    git("add", "b.txt");
    const s = await call("git_restore", { paths: ["b.txt"], staged: true });
    expect(s.json.results[0]).toMatchObject({ ok: true, message: "unstaged" });
    expect(git("diff", "--cached", "--name-only")).toBe("");
    expect(await read("b.txt")).toBe("b2\n");
  });

  it("rejects escapes, sensitive files, pathspec magic, root and untracked files", async () => {
    await write(".env", "SECRET=1\n");
    await write("untracked.txt", "u\n");
    const call = await connect();
    for (const p of ["../x", ".env", ":(glob)*", "*.txt", ".", "untracked.txt"]) {
      const r = await call("git_restore", { paths: [p] });
      expect(r.isError, p).toBe(true);
      expect(r.json.results[0].ok, p).toBe(false);
    }
    const u = await call("git_restore", { paths: ["untracked.txt"] });
    expect(u.json.results[0].message).toMatch(/trash_file/);
    expect(await exists("untracked.txt")).toBe(true);
  });
});

describe("trash_file", () => {
  it("moves files into .agent-trash/<timestamp>/ and excludes it from git once", async () => {
    await write("dir/x.txt", "x\n");
    await write("y.txt", "y\n");
    const call = await connect();
    const r1 = await call("trash_file", { path: "dir/x.txt" });
    expect(r1.isError).toBe(false);
    expect(r1.json.trashLocation).toMatch(/^proj:\.agent-trash\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(-\d+)?\/dir\/x\.txt$/);
    expect(await exists("dir/x.txt")).toBe(false);
    expect(await read(r1.json.trashLocation.slice("proj:".length))).toBe("x\n");
    const r2 = await call("trash_file", { path: "y.txt" });
    expect(r2.isError).toBe(false);
    expect(r2.json.trashLocation).not.toBe(r1.json.trashLocation);

    const exclude = await fs.readFile(path.join(root, ".git/info/exclude"), "utf8");
    expect(exclude.split("\n").filter((l) => l === ".agent-trash/")).toHaveLength(1);
    expect(git("status", "--porcelain")).not.toContain(".agent-trash");
  });

  it("refuses sensitive files, symlink escapes, root, .git and the trash itself", async () => {
    await write(".env", "SECRET=1\n");
    await fs.writeFile(path.join(outside, "secret.txt"), "s\n");
    await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
    const call = await connect();
    for (const p of [".env", "link.txt", ".", "proj:", ".git/HEAD"]) {
      expect((await call("trash_file", { path: p })).isError, p).toBe(true);
    }
    await write("z.txt", "z\n");
    const r = await call("trash_file", { path: "z.txt" });
    expect((await call("trash_file", { path: r.json.trashLocation })).isError).toBe(true);
    expect(await fs.readFile(path.join(outside, "secret.txt"), "utf8")).toBe("s\n");
  });

  it("trashes an in-root symlink itself, not its target", async () => {
    await fs.symlink("a.txt", path.join(root, "alias.txt"));
    const call = await connect();
    const r = await call("trash_file", { path: "alias.txt" });
    expect(r.isError).toBe(false);
    expect(await read("a.txt")).toBe("a1\n");
    expect(await exists("alias.txt")).toBe(false);
  });
});

describe("read-only mode", () => {
  it("only exposes checkpoint_list", async () => {
    await write("a.txt", "a2\n");
    const call = await connect({ readOnly: true });
    for (const [name, args] of [
      ["checkpoint_create", {}],
      ["checkpoint_restore", { checkpointId: "cp-x" }],
      ["git_restore", { paths: ["a.txt"] }],
      ["trash_file", { path: "a.txt" }],
    ] as const) {
      expect((await call(name, args)).isError, name).toBe(true);
    }
    expect(await read("a.txt")).toBe("a2\n");
    expect((await call("checkpoint_list")).isError).toBe(false);
  });
});

/** Lay out a fake bare repository at `dir` whose config runs a command via core.fsmonitor. */
async function plantBareRepo(dir: string, marker: string) {
  await fs.mkdir(path.join(dir, "objects"), { recursive: true });
  await fs.mkdir(path.join(dir, "refs"), { recursive: true });
  await fs.writeFile(path.join(dir, "HEAD"), "ref: refs/heads/main\n");
  await fs.writeFile(
    path.join(dir, "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch '${marker}' #"\n`,
  );
}

describe("hardening", () => {
  it("never lets a planted bare repository run core.fsmonitor", async () => {
    await fs.rm(path.join(root, ".git"), { recursive: true, force: true });
    const marker = path.join(outside, "pwned");
    await plantBareRepo(root, marker);
    const call = await connect();
    await call("checkpoint_create", {});
    await call("checkpoint_list");
    await call("checkpoint_restore", { checkpointId: "cp-x", dryRun: true });
    await call("git_restore", { paths: ["a.txt"] });
    expect((await call("trash_file", { path: "b.txt" })).isError).toBe(false);
    await expect(fs.access(marker)).rejects.toThrow();
    // Sanity: plain git does run it, so the test exercises the real attack.
    try {
      execFileSync("git", ["status"], { cwd: root, stdio: "ignore", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
    } catch {
      /* exit code irrelevant */
    }
    // (Skipped silently when the user's own git config already refuses implicit bare repos.)
    const userGitRefuses = /explicit/.test(
      (() => {
        try {
          return execFileSync("git", ["config", "--global", "safe.bareRepository"], { encoding: "utf8" });
        } catch {
          return "";
        }
      })(),
    );
    if (!userGitRefuses) expect(await fs.access(marker).then(() => true, () => false)).toBe(true);
  });

  it("keeps secrets of any case and in secret directories out of checkpoints, previews and restores", async () => {
    const secrets: Record<string, string> = {
      ".ENV": "S1=topsecret-env\n",
      "PROD.PEM": "topsecret-pem\n",
      Credentials: "topsecret-creds\n",
      "MySecret.txt": "topsecret-mysecret\n",
      "config/secrets/db.yaml": "topsecret-db\n",
      ".Env.Local": "topsecret-envlocal\n",
    };
    for (const [f, c] of Object.entries(secrets)) await write(f, c);
    await write("src/useSecret.ts", "export const ok = 1;\n");
    // A secret that is already tracked in HEAD and then edited.
    await write("tracked.key", "old-key\n");
    git("add", "-f", "tracked.key");
    git("commit", "-q", "-m", "key");
    await write("tracked.key", "topsecret-newkey\n");
    await write("a.txt", "a2\n");

    const call = await connect();
    const cp = await call("checkpoint_create", {});
    expect(cp.isError).toBe(false);
    const sha = git("rev-parse", `refs/agent-checkpoints/${cp.json.id}`).trim();
    const files = git("ls-tree", "-r", "--name-only", sha).split("\n").filter(Boolean);
    expect(files).toContain("src/useSecret.ts");
    expect(files).toContain("a.txt");
    for (const f of [...Object.keys(secrets), "tracked.key"]) expect(files, f).not.toContain(f);
    // No object in the checkpoint holds secret content.
    const all = git("archive", "--format=tar", sha);
    expect(all).not.toContain("topsecret");
    expect(JSON.stringify(cp.json)).not.toMatch(/secret\/|\.ENV|PROD\.PEM|Credentials|tracked\.key/i);

    for (const f of Object.keys(secrets)) await write(f, "changed-topsecret\n");
    await write("tracked.key", "changed-topsecret\n");
    await write("a.txt", "a3\n");
    const dry = await call("checkpoint_restore", { checkpointId: cp.json.id, dryRun: true });
    expect(dry.isError).toBe(false);
    expect(dry.text).not.toContain("topsecret");
    expect(dry.json.wouldRestore).toEqual(["a.txt"]);

    const r = await call("checkpoint_restore", { checkpointId: cp.json.id });
    expect(r.json.restored).toEqual(["a.txt"]);
    for (const f of Object.keys(secrets)) expect(await read(f)).toBe("changed-topsecret\n");
    expect(await read("tracked.key")).toBe("changed-topsecret\n");
    const safetySha = git("rev-parse", `refs/agent-checkpoints/${r.json.safetyCheckpointId}`).trim();
    expect(git("archive", "--format=tar", safetySha)).not.toContain("topsecret");
  });

  it("drops diff sections for denied paths (backstop)", () => {
    const diff = [
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n",
      "diff --git a/.ENV b/.ENV\n--- a/.ENV\n+++ b/.ENV\n@@ -1 +1 @@\n-S=1\n+S=2\n",
      'diff --git "a/sec rets/\\303\\251.pem" "b/sec rets/\\303\\251.pem"\n+leak\n',
    ].join("");
    const deny = (p: string) => !/\.env$|\.pem$/i.test(p);
    const out = filterDiffSections(diff, deny);
    expect(out).toContain("+y");
    expect(out).not.toContain("S=2");
    expect(out).not.toContain("leak");
    expect(diffHeaderPaths('diff --git "a/sec rets/\\303\\251.pem" "b/sec rets/\\303\\251.pem"')).toContain("sec rets/é.pem");
  });

  it("serializes concurrent checkpoint_create calls", async () => {
    await write("a.txt", "a2\n");
    const call = await connect();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => call("checkpoint_create", { label: `c${i}` })));
    expect(results.every((r) => !r.isError)).toBe(true);
    const list = await call("checkpoint_list");
    expect(list.json.count).toBe(8);
    expect(git("for-each-ref", "refs/agent-checkpoints/").trim().split("\n")).toHaveLength(8);
    await expect(fs.access(path.join(root, ".git/agent-checkpoints.lock"))).rejects.toThrow();
  });

  it("breaks a stale lockfile but waits for a fresh one", async () => {
    const lock = path.join(root, ".git/agent-checkpoints.lock");
    await fs.writeFile(lock, "999999\n");
    const old = new Date(Date.now() - 10 * 60_000);
    await fs.utimes(lock, old, old);
    const call = await connect();
    expect((await call("checkpoint_create", {})).isError).toBe(false);

    await fs.writeFile(lock, "999999\n");
    const pending = call("checkpoint_create", {});
    await new Promise((r) => setTimeout(r, 300));
    await fs.rm(lock);
    expect((await pending).isError).toBe(false);
  });

  it("ensureGitExclude never writes into an enclosing repository outside the root", async () => {
    execFileSync("git", ["init", "-q"], { cwd: outside });
    const sub = path.join(outside, "sub");
    await fs.mkdir(sub);
    await ensureGitExclude(sub, ".agent/");
    const exclude = await fs.readFile(path.join(outside, ".git/info/exclude"), "utf8").catch(() => "");
    expect(exclude).not.toContain(".agent/");
    await ensureGitExclude(root, ".agent/");
    expect(await fs.readFile(path.join(root, ".git/info/exclude"), "utf8")).toContain(".agent/");
  });
});

describe("edge cases", () => {
  it("does not list unchanged untracked files as restorable", async () => {
    await write("u.txt", "same\n");
    const call = await connect();
    const cp = await call("checkpoint_create", {});
    await write("a.txt", "a9\n");
    const dry = await call("checkpoint_restore", { checkpointId: cp.json.id, dryRun: true });
    expect(dry.json.wouldRestore).toEqual(["a.txt"]);
    expect(dry.json.diff).not.toContain("u.txt");
    expect(dry.json.addedSinceCheckpoint).toEqual([]);
  });

  it("reports nested repositories as notCaptured", async () => {
    await fs.mkdir(path.join(root, "nested"));
    execFileSync("git", ["init", "-q"], { cwd: path.join(root, "nested") });
    await write("nested/x.txt", "x\n");
    const call = await connect();
    const cp = await call("checkpoint_create", {});
    expect(cp.json.notCaptured).toEqual(["nested"]);
    const sha = git("rev-parse", `refs/agent-checkpoints/${cp.json.id}`).trim();
    expect(git("ls-tree", "-r", "--name-only", sha)).not.toContain("nested");
    const r = await call("checkpoint_restore", { checkpointId: cp.json.id });
    expect(r.json.notCaptured).toEqual(["nested"]);
    expect(r.json.restored).toEqual([]);
  });

  it("skips untracked files above the cap with a warning", async () => {
    await Promise.all(Array.from({ length: 5001 }, (_, i) => fs.writeFile(path.join(root, `gen-${i}.txt`), `${i}\n`)));
    await write("a.txt", "a2\n");
    const call = await connect();
    const cp = await call("checkpoint_create", {});
    expect(cp.isError).toBe(false);
    expect(cp.json.warning).toMatch(/5001 untracked file\(s\) were NOT captured.*\.gitignore/);
    expect(cp.json.changedFiles).toEqual(["a.txt"]);
  }, 30_000);

  it("git_restore unstages in a repository without commits and accepts literal [*? names", async () => {
    await write("[x]*?.txt", "v1\n");
    git("add", "--", ":(literal)[x]*?.txt");
    git("commit", "-q", "-m", "odd");
    await write("[x]*?.txt", "v2\n");
    await write("xa.txt", "decoy\n");
    const call = await connect();
    const r = await call("git_restore", { paths: ["[x]*?.txt"] });
    expect(r.isError).toBe(false);
    expect(await read("[x]*?.txt")).toBe("v1\n");
    expect((await call("git_restore", { paths: [":(glob)*"] })).isError).toBe(true);

    await fs.rm(path.join(root, ".git"), { recursive: true, force: true });
    git("init", "-q");
    git("add", "a.txt");
    const s = await call("git_restore", { paths: ["a.txt"], staged: true });
    expect(s.json.results[0]).toMatchObject({ ok: true, message: "unstaged" });
    expect(git("ls-files")).toBe("");
    expect(await read("a.txt")).toBe("a1\n");
  });
});
