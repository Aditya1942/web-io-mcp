import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ProjectRoot } from "../config.js";
import { isInside } from "../security/sandbox.js";
import { childEnv, runProcess } from "../util/exec.js";
import { budgetText, truncationMeta } from "../util/format.js";
import { ensureGitExclude } from "../util/git-exclude.js";
import { safeGitArgs } from "../util/git-safe.js";
import { READ_ONLY_ANNOTATIONS, ToolError, describeError, jsonResult, safeHandler, type ToolContext } from "./common.js";

/** Directories the server itself writes into the project; never captured or restored. */
export const AGENT_DIRS = [".agent", ".agent-trash"];
const MAX_CHECKPOINTS = 50;
const MAX_STORED_FILES = 200;
const REF_PREFIX = "refs/agent-checkpoints/";
const INDEX_FILE = "agent-checkpoints.json";
/** Internal listings (ls-files, ls-tree) may be far larger than tool output. */
const INTERNAL_MAX_OUTPUT = 64 * 1024 * 1024;
const DIFF_PREVIEW_BYTES = 100 * 1024;
/** Above either limit untracked files are left out of a checkpoint (with a warning). */
const MAX_UNTRACKED_FILES = 5000;
const MAX_UNTRACKED_BYTES = 200 * 1024 * 1024;
const LOCK_FILE = "agent-checkpoints.lock";
const STALE_LOCK_MS = 120_000;
const IDENTITY = {
  GIT_AUTHOR_NAME: "local-coding-mcp",
  GIT_AUTHOR_EMAIL: "local-coding-mcp@localhost",
  GIT_COMMITTER_NAME: "local-coding-mcp",
  GIT_COMMITTER_EMAIL: "local-coding-mcp@localhost",
};

export interface CheckpointEntry {
  id: string;
  label: string;
  sha: string;
  createdAt: string;
  branch: string | null;
  head: string | null;
  changedFiles: string[];
  changedFileCount: number;
  /** Nested repositories / submodules whose contents are not in the snapshot. */
  notCaptured?: string[];
}

interface Snapshot {
  tree: string;
  /** Number of untracked files left out because there were too many / too large; 0 when none were. */
  untrackedSkipped: number;
  notCaptured: string[];
}

interface Repo {
  root: ProjectRoot;
  top: string;
  gitDir: string;
}

/** Timestamp safe for file names, e.g. 2026-12-18T17-30-11-123Z. */
export function fileTimestamp(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, "-");
}

function isAgentPath(rel: string): boolean {
  const first = rel.split("/")[0]!;
  return AGENT_DIRS.includes(first);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** In-process queue per git dir; the lockfile below covers other processes. */
const repoQueues = new Map<string, Promise<unknown>>();

async function withRepoLock<T>(gitDir: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  const prev = repoQueues.get(gitDir) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const lockFile = path.join(gitDir, LOCK_FILE);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const fh = await fs.open(lockFile, "wx");
        await fh.writeFile(`${process.pid}\n`).finally(() => fh.close());
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const st = await fs.stat(lockFile).catch(() => null);
        if (st && Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          await fs.rm(lockFile, { force: true });
          continue;
        }
        if (Date.now() > deadline) throw new ToolError("Another checkpoint operation is in progress; try again shortly.");
        await sleep(25 + Math.random() * 50);
      }
    }
    try {
      return await fn();
    } finally {
      await fs.rm(lockFile, { force: true });
    }
  });
  repoQueues.set(gitDir, run);
  try {
    return await run;
  } finally {
    if (repoQueues.get(gitDir) === run) repoQueues.delete(gitDir);
  }
}

/** Unquote a C-style quoted git path ("a\tb" -> a<TAB>b, octal escapes as UTF-8 bytes). */
function unquoteGitPath(q: string): string {
  if (!q.startsWith('"')) return q;
  const body = q.slice(1, q.endsWith('"') ? -1 : undefined);
  const bytes: number[] = [];
  const map: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const n = body[i + 1] ?? "";
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(map[n] ?? n.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Paths named by a `diff --git` header line (best effort; both sides). */
export function diffHeaderPaths(header: string): string[] {
  const rest = header.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*")\s+(.*)$/.exec(rest);
    if (!m) return [rest];
    return [unquoteGitPath(m[1]!).replace(/^a\//, ""), unquoteGitPath(m[2]!).replace(/^b\//, "")];
  }
  if (rest.endsWith('"')) {
    const idx = rest.lastIndexOf(' "');
    return [rest.slice(0, idx).replace(/^a\//, ""), unquoteGitPath(rest.slice(idx + 1)).replace(/^b\//, "")];
  }
  // Without renames both sides are the same path: "a/X b/X".
  if (rest.length >= 5 && (rest.length - 5) % 2 === 0) {
    const len = (rest.length - 5) / 2;
    const a = rest.slice(2, 2 + len);
    const b = rest.slice(2 + len + 3);
    if (a === b) return [a];
  }
  const parts = rest.split(" b/");
  return [parts[0]!.replace(/^a\//, ""), parts.slice(1).join(" b/")];
}

/** Drop every diff section whose path is rejected by `keep` (backstop for secrets in diffs). */
export function filterDiffSections(diff: string, keep: (rel: string) => boolean): string {
  const sections = diff.split(/(?=^diff --git )/m);
  return sections
    .filter((sec) => {
      if (!sec.startsWith("diff --git ")) return true;
      const header = sec.slice(0, sec.indexOf("\n") === -1 ? undefined : sec.indexOf("\n"));
      return diffHeaderPaths(header).every((p) => keep(p));
    })
    .join("");
}

export function registerCheckpointTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;

  // Hooks are project code; none of these commands should run them. safeGitArgs blocks
  // planted bare repositories and core.fsmonitor; core.splitIndex=false keeps the
  // throwaway index self-contained.
  const baseArgs = [
    "--no-pager",
    "-c",
    "core.quotepath=off",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.splitIndex=false",
  ];

  async function git(cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; internal?: boolean } = {}): Promise<string> {
    const maxOutputBytes = opts.internal ? Math.max(INTERNAL_MAX_OUTPUT, config.maxOutputBytes) : config.maxOutputBytes;
    const res = await runProcess("git", safeGitArgs([...baseArgs, ...args]), {
      cwd,
      timeoutMs: config.callTimeoutMs,
      maxOutputBytes,
      env: childEnv({ GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, ...opts.env }),
    }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new ToolError("git is not installed or not on PATH.");
      throw err;
    });
    if (res.timedOut) throw new ToolError(`git ${args[0]} timed out after ${config.callTimeoutMs / 1000}s.`);
    if (res.exitCode !== 0) {
      const msg = res.stderr.trim() || `exit code ${res.exitCode}`;
      if (/not a git repository|cannot use bare repository/i.test(msg)) throw new ToolError("Not a git repository.");
      throw new ToolError(`git ${args[0]} failed: ${msg}`);
    }
    if (res.stdoutTruncated && opts.internal) throw new ToolError(`git ${args[0]} output was too large.`);
    return res.stdout;
  }

  const nul = (out: string) => out.split("\0").filter(Boolean);
  /** Files a checkpoint may store, show or write: never sensitive files or server bookkeeping. */
  const keep = (rel: string) => !sandbox.isDenied(rel) && !isAgentPath(rel);

  /** The repository for a root. The root must be the repository's top level. */
  async function openRepo(rootRef: string | undefined): Promise<Repo> {
    const root = sandbox.getRoot(rootRef);
    let top: string;
    try {
      top = await fs.realpath((await git(root.path, ["rev-parse", "--show-toplevel"])).trim());
    } catch (err) {
      if (err instanceof ToolError && /not a git repository/i.test(err.message)) {
        throw new ToolError(`${root.alias} is not a git repository; checkpoints need git (run git init first).`);
      }
      throw err;
    }
    const rootReal = await fs.realpath(root.path).catch(() => root.path);
    if (top !== rootReal) {
      throw new ToolError(
        isInside(top, rootReal, false)
          ? `${root.alias} is not a git repository itself (a nested repository was found); checkpoints need the project root to be the repository top level.`
          : `The repository's top level is outside ${root.alias}; checkpoints need the project root to be the repository top level.`,
      );
    }
    const gitDir = path.resolve(top, (await git(top, ["rev-parse", "--absolute-git-dir"])).trim());
    return { root, top, gitDir };
  }

  async function headSha(repo: Repo): Promise<string | null> {
    const res = await git(repo.top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => "");
    return res.trim() || null;
  }

  async function currentBranch(repo: Repo): Promise<string | null> {
    const res = await git(repo.top, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
    return res.trim() || null;
  }

  /**
   * Pathspecs that keep sensitive files and the server's own directories out up front
   * (a cheap first pass; the authoritative filter is `keep` on the index afterwards).
   * Broad patterns like `*secret*` are left to `keep`, which exempts source files.
   */
  function excludeSpecs(): string[] {
    return [
      ...sandbox.strictDenyPatterns().map((pat) => `:(exclude,glob,icase)**/${pat}`),
      ...AGENT_DIRS.map((d) => `:(exclude,top,literal)${d}`),
    ];
  }

  /** Remove paths from the index named by `env.GIT_INDEX_FILE` (or the real one). */
  async function removeFromIndex(repo: Repo, paths: string[], env: NodeJS.ProcessEnv, tmpDir: string): Promise<void> {
    if (!paths.length) return;
    const list = path.join(tmpDir, `rm-${crypto.randomBytes(4).toString("hex")}`);
    await fs.writeFile(list, paths.join("\0") + "\0");
    await git(
      repo.top,
      ["rm", "--cached", "-r", "-f", "-q", "--ignore-unmatch", `--pathspec-from-file=${list}`, "--pathspec-file-nul"],
      { env: { ...env, GIT_LITERAL_PATHSPECS: "1" }, internal: true },
    );
  }

  /**
   * Write a tree of the working tree (tracked changes plus untracked, non-ignored
   * files) through a throwaway index, without touching the working tree, the real
   * index, HEAD or the stash list. The real index is copied so git can reuse its stat
   * cache instead of rehashing every tracked file.
   */
  async function snapshotTree(repo: Repo, head: string | null): Promise<Snapshot> {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-checkpoint-"));
    const env = { GIT_INDEX_FILE: path.join(tmpDir, "index"), ...IDENTITY };
    try {
      const realIndex = path.resolve(repo.top, (await git(repo.top, ["rev-parse", "--git-path", "index"])).trim());
      const copied = await fs.copyFile(realIndex, env.GIT_INDEX_FILE).then(
        () => true,
        (err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return false;
          throw err;
        },
      );
      if (copied) {
        // Git's racy-clean check compares entry mtimes with the index file's mtime. A
        // fresh copy would look newer than recent edits, so same-size edits made in
        // the same second as the last index write would be missed. Backdate the copy
        // (a little earlier than the original is safe: it only forces more rehashing).
        const st = await fs.stat(realIndex);
        const t = Math.floor(st.mtimeMs / 1000) - 1;
        await fs.utimes(env.GIT_INDEX_FILE, t, t);
      }
      if (!copied && head) await git(repo.top, ["read-tree", head], { env });

      const untracked = nul(
        await git(repo.top, ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...excludeSpecs()], { env, internal: true }),
      );
      // Embedded repositories show up as a single "dir/" entry.
      const nestedRepos = untracked.filter((f) => f.endsWith("/")).map((f) => f.replace(/\/+$/, ""));
      const files = untracked.filter((f) => !f.endsWith("/") && keep(f));
      let skip = files.length > MAX_UNTRACKED_FILES;
      if (!skip) {
        let total = 0;
        for (let i = 0; i < files.length && !skip; i += 256) {
          const sizes = await Promise.all(
            files.slice(i, i + 256).map((f) => fs.lstat(path.join(repo.top, f)).then((st) => st.size, () => 0)),
          );
          total += sizes.reduce((a, b) => a + b, 0);
          skip = total > MAX_UNTRACKED_BYTES;
        }
      }

      // Embedded repositories would become gitlinks (or fail when they have no commit).
      const nestedSpecs = nestedRepos.map((d) => `:(exclude,top,literal)${d}`);
      await git(repo.top, ["add", skip ? "--update" : "--all", "--", ".", ...excludeSpecs(), ...nestedSpecs], {
        env,
        internal: true,
      });

      const nested = new Set(nestedRepos);
      const remove: string[] = [];
      const gitlinks: string[] = [];
      for (const rec of nul(await git(repo.top, ["ls-files", "--stage", "-z"], { env, internal: true }))) {
        const tab = rec.indexOf("\t");
        const mode = rec.slice(0, rec.indexOf(" "));
        const file = rec.slice(tab + 1);
        if (!keep(file) || (mode === "160000" && nested.has(file))) remove.push(file);
        else if (mode === "160000") gitlinks.push(file);
      }
      await removeFromIndex(repo, [...new Set(remove)], env, tmpDir);
      const tree = (await git(repo.top, ["write-tree"], { env })).trim();
      return {
        tree,
        untrackedSkipped: skip ? files.length : 0,
        notCaptured: [...new Set([...nestedRepos.filter(keep), ...gitlinks])].sort(),
      };
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  const indexPath = (repo: Repo) => path.join(repo.gitDir, INDEX_FILE);

  async function readIndex(repo: Repo): Promise<CheckpointEntry[]> {
    try {
      const data = JSON.parse(await fs.readFile(indexPath(repo), "utf8")) as unknown;
      return Array.isArray(data) ? (data as CheckpointEntry[]).filter((e) => e && typeof e.id === "string" && typeof e.sha === "string") : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || err instanceof SyntaxError) return [];
      throw err;
    }
  }

  async function writeIndex(repo: Repo, entries: CheckpointEntry[]): Promise<void> {
    const file = indexPath(repo);
    const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
    await fs.rename(tmp, file);
  }

  const lock = <T>(repo: Repo, fn: () => Promise<T>) => withRepoLock(repo.gitDir, config.callTimeoutMs, fn);

  function untrackedWarning(n: number): string {
    return `${n} untracked file(s) were NOT captured (more than ${MAX_UNTRACKED_FILES} files or ${MAX_UNTRACKED_BYTES / 1024 / 1024} MiB). Add build output and dependencies to .gitignore so checkpoints can include new files.`;
  }

  /** Snapshot the working tree into a commit and record it. Call with the repo lock held. */
  async function createCheckpoint(
    repo: Repo,
    label: string,
  ): Promise<{ entry: CheckpointEntry; clean: boolean; snapshot: Snapshot }> {
    const head = await headSha(repo);
    const branch = await currentBranch(repo);
    const snapshot = await snapshotTree(repo, head);
    const message = `checkpoint: ${label || "(no label)"}`;
    const sha = (
      await git(repo.top, ["commit-tree", "--no-gpg-sign", snapshot.tree, ...(head ? ["-p", head] : []), "-m", message], {
        env: IDENTITY,
      })
    ).trim();

    const changedFiles = (
      head
        ? nul(await git(repo.top, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", head, sha], { internal: true }))
        : nul(await git(repo.top, ["ls-tree", "-r", "--name-only", "-z", sha], { internal: true }))
    ).filter(keep);

    const now = new Date();
    const id = `cp-${now.toISOString().replace(/\D/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`;
    await git(repo.top, ["update-ref", "-m", `checkpoint ${id}`, `${REF_PREFIX}${id}`, sha]);
    const entry: CheckpointEntry = {
      id,
      label,
      sha,
      createdAt: now.toISOString(),
      branch,
      head,
      changedFiles: changedFiles.slice(0, MAX_STORED_FILES),
      changedFileCount: changedFiles.length,
      ...(snapshot.notCaptured.length ? { notCaptured: snapshot.notCaptured.slice(0, MAX_STORED_FILES) } : {}),
    };
    const entries = [...(await readIndex(repo)), entry];
    const dropped = entries.splice(0, Math.max(0, entries.length - MAX_CHECKPOINTS));
    await writeIndex(repo, entries);
    for (const old of dropped) {
      await git(repo.top, ["update-ref", "-d", `${REF_PREFIX}${old.id}`]).catch(() => {});
    }
    return { entry, clean: changedFiles.length === 0, snapshot };
  }

  async function findCheckpoint(repo: Repo, id: string): Promise<CheckpointEntry> {
    const entry = (await readIndex(repo)).find((e) => e.id === id);
    if (!entry) throw new ToolError(`Unknown checkpoint "${id}". Call checkpoint_list to see the available ones.`);
    const ok = await git(repo.top, ["cat-file", "-e", `${entry.sha}^{commit}`]).then(() => true, () => false);
    if (!ok) throw new ToolError(`Checkpoint "${id}" points at a commit that no longer exists.`);
    return entry;
  }

  /** Resolve user paths into literal pathspecs relative to the repository top. */
  async function userSpecs(repo: Repo, paths: string[] | undefined, rootRef: string | undefined): Promise<string[]> {
    if (!paths?.length) return ["."];
    const specs: string[] = [];
    for (const p of paths) {
      const target = await sandbox.resolveSafePath(p, { root: rootRef ?? repo.root.alias, allowRoot: true, forWrite: true });
      if (!isInside(target.absolute, repo.top, true)) throw new ToolError(`${target.display} is not in this repository.`);
      if (isAgentPath(target.relative)) throw new ToolError(`${target.display} is server bookkeeping and cannot be restored.`);
      specs.push(target.relative ? `:(top,literal)${target.relative}` : ".");
    }
    return specs;
  }

  /**
   * What restoring would do, comparing a snapshot tree of the current working tree
   * with the checkpoint: files to write, files added since, and nested repositories
   * whose contents a checkpoint cannot hold.
   */
  async function planRestore(repo: Repo, nowTree: string, sha: string, specs: string[]) {
    const raw = nul(
      await git(repo.top, ["diff-tree", "-r", "-z", "--raw", "--no-renames", nowTree, sha, "--", ...specs], { internal: true }),
    );
    const toRestore: string[] = [];
    const missingNow: string[] = [];
    const added: string[] = [];
    const notCaptured: string[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [oldMode, newMode, , , status] = raw[i]!.replace(/^:/, "").split(" ");
      const file = raw[i + 1]!;
      if (!keep(file)) continue;
      if (oldMode === "160000" || newMode === "160000") {
        notCaptured.push(file);
        continue;
      }
      if (status === "D") added.push(file);
      else {
        toRestore.push(file);
        if (status === "A") missingNow.push(file);
      }
    }
    return { toRestore, missingNow, addedSinceCheckpoint: added, notCaptured };
  }

  const rootArg = z.string().optional().describe("Project root alias.");
  const idArg = z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid checkpoint id.")
    .describe("Checkpoint id from checkpoint_create or checkpoint_list.");

  // ------------------------------------------------------------ checkpoint_list
  server.registerTool(
    "checkpoint_list",
    {
      title: "List checkpoints",
      description: "List saved working-tree checkpoints for a repository, newest first.",
      inputSchema: { root: rootArg },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("checkpoint_list", async ({ root }) => {
      const repo = await openRepo(root);
      const entries = (await readIndex(repo)).reverse().map((e) => ({
        id: e.id,
        label: e.label,
        createdAt: e.createdAt,
        branch: e.branch,
        changedFileCount: e.changedFileCount ?? e.changedFiles?.length ?? 0,
      }));
      return jsonResult({ checkpoints: entries, count: entries.length });
    }),
  );

  // Checkpoints write refs and bookkeeping into .git, and the rest change files.
  if (config.readOnly) return;

  // ---------------------------------------------------------- checkpoint_create
  server.registerTool(
    "checkpoint_create",
    {
      title: "Create checkpoint",
      description:
        "Save a snapshot of the working tree (uncommitted edits and new untracked files, not ignored or sensitive files) that checkpoint_restore can return to. Does not change files, the index, the branch or the stash list. Create one before risky multi-file edits.",
      inputSchema: {
        label: z.string().max(200).optional().describe("Short description, e.g. 'before refactoring auth'."),
        root: rootArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safeHandler("checkpoint_create", async ({ label, root }) => {
      if (config.readOnly) throw new ToolError("Server is in read-only mode.");
      const repo = await openRepo(root);
      const { entry, clean, snapshot } = await lock(repo, () =>
        createCheckpoint(repo, (label ?? "").replace(/[\r\n]+/g, " ").trim()),
      );
      return jsonResult({
        id: entry.id,
        label: entry.label,
        createdAt: entry.createdAt,
        branch: entry.branch,
        changedFileCount: entry.changedFileCount,
        changedFiles: entry.changedFiles,
        ...(snapshot.notCaptured.length ? { notCaptured: snapshot.notCaptured } : {}),
        ...(snapshot.untrackedSkipped ? { warning: untrackedWarning(snapshot.untrackedSkipped) } : {}),
        note:
          (clean
            ? "The working tree has no uncommitted changes; this checkpoint matches HEAD."
            : `Captured ${entry.changedFileCount} changed or new file(s). Restore with checkpoint_restore.`) +
          (snapshot.notCaptured.length
            ? " Nested repositories/submodules (notCaptured) are not snapshotted; only their commit pointer is recorded, if tracked."
            : ""),
      });
    }),
  );

  // --------------------------------------------------------- checkpoint_restore
  server.registerTool(
    "checkpoint_restore",
    {
      title: "Restore checkpoint",
      description:
        "Restore files in the working tree to their content in a checkpoint (all files, or only the given paths). The index is not touched, files created after the checkpoint are kept and listed, and sensitive files are never written. A safety checkpoint of the current state is created first. Use dryRun to preview the diff.",
      inputSchema: {
        checkpointId: idArg,
        root: rootArg,
        dryRun: z.boolean().default(false).describe("Only show what would change."),
        paths: z.array(z.string().min(1)).max(200).optional().describe("Limit the restore to these files or directories."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    safeHandler("checkpoint_restore", async ({ checkpointId, root, dryRun, paths }) => {
      if (config.readOnly) throw new ToolError("Server is in read-only mode.");
      const repo = await openRepo(root);
      const entry = await findCheckpoint(repo, checkpointId);
      const specs = await userSpecs(repo, paths, root);

      return lock(repo, async () => {
        if (dryRun) {
          const snap = await snapshotTree(repo, await headSha(repo));
          const plan = await planRestore(repo, snap.tree, entry.sha, specs);
          // Files added since the checkpoint are kept, so leave deletions (filter "d") out.
          const diffArgs = ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--diff-filter=d", snap.tree, entry.sha];
          const stat = await git(repo.top, [...diffArgs, "--stat", "--", ...specs], { internal: true });
          const rawDiff = filterDiffSections(await git(repo.top, [...diffArgs, "--", ...specs], { internal: true }), keep);
          const diff = budgetText(rawDiff, {
            maxBytes: Math.min(DIFF_PREVIEW_BYTES, config.maxOutputBytes),
            hint: "Diff truncated; pass paths to narrow it.",
          });
          const notCaptured = [...new Set([...plan.notCaptured, ...snap.notCaptured])].sort();
          return jsonResult({
            dryRun: true,
            checkpointId: entry.id,
            wouldRestore: plan.toRestore,
            addedSinceCheckpoint: plan.addedSinceCheckpoint,
            ...(notCaptured.length ? { notCaptured } : {}),
            ...(snap.untrackedSkipped ? { warning: untrackedWarning(snap.untrackedSkipped) } : {}),
            stat: budgetText(stat, { maxBytes: 16 * 1024 }).text.trimEnd(),
            diff: diff.text,
            ...truncationMeta(diff),
            note: "The diff shows how files would change: current working tree (-) to checkpoint (+). Files added since the checkpoint are kept.",
          });
        }

        const safety = await createCheckpoint(repo, `auto: before restore ${entry.id}`);
        const plan = await planRestore(repo, safety.snapshot.tree, entry.sha, specs);
        if (safety.snapshot.untrackedSkipped) {
          // The safety checkpoint lacks untracked files: never overwrite one it could not save.
          const unsaved: string[] = [];
          for (const f of plan.missingNow) {
            if (await fs.lstat(path.join(repo.top, f)).then(() => true, () => false)) unsaved.push(f);
          }
          if (unsaved.length) {
            throw new ToolError(
              `Refusing to overwrite ${unsaved.length} untracked file(s) (e.g. ${unsaved.slice(0, 5).join(", ")}) that the safety checkpoint could not capture. ${untrackedWarning(safety.snapshot.untrackedSkipped)}`,
            );
          }
        }
        if (plan.toRestore.length) {
          const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-restore-"));
          try {
            const list = path.join(tmpDir, "paths");
            await fs.writeFile(list, plan.toRestore.join("\0") + "\0");
            // Only files the checkpoint has: `git restore .` would delete tracked files it lacks.
            await git(
              repo.top,
              ["restore", `--source=${entry.sha}`, "--worktree", `--pathspec-from-file=${list}`, "--pathspec-file-nul"],
              { env: { GIT_LITERAL_PATHSPECS: "1" } },
            );
          } finally {
            await fs.rm(tmpDir, { recursive: true, force: true });
          }
        }
        const notCaptured = [...new Set([...plan.notCaptured, ...safety.snapshot.notCaptured])].sort();
        return jsonResult({
          checkpointId: entry.id,
          restored: plan.toRestore,
          restoredCount: plan.toRestore.length,
          addedSinceCheckpoint: plan.addedSinceCheckpoint,
          ...(notCaptured.length ? { notCaptured } : {}),
          safetyCheckpointId: safety.entry.id,
          note:
            (plan.toRestore.length
              ? `Restored ${plan.toRestore.length} file(s).`
              : "Nothing to restore; files already match the checkpoint.") +
            (plan.addedSinceCheckpoint.length ? " Files created after the checkpoint were kept; use trash_file to remove them." : "") +
            (notCaptured.length ? " Nested repositories/submodules (notCaptured) were not restored." : "") +
            ` To undo, restore checkpoint ${safety.entry.id}.`,
        });
      });
    }),
  );

  // ---------------------------------------------------------------- git_restore
  server.registerTool(
    "git_restore",
    {
      title: "Discard changes to files",
      description:
        "Discard uncommitted edits to the given tracked files or directories, returning them to their staged (or committed) content. With staged=true, only unstage them and keep the edits. Untracked files are refused; use trash_file for those. Consider checkpoint_create first.",
      inputSchema: {
        paths: z.array(z.string().min(1)).min(1).max(200).describe("Files or directories to restore, taken literally (no globs or pathspec magic)."),
        root: rootArg,
        staged: z.boolean().default(false).describe("Unstage only (git restore --staged); the working tree is kept."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    safeHandler("git_restore", async ({ paths, root, staged }) => {
      if (config.readOnly) throw new ToolError("Server is in read-only mode.");
      const repo = await openRepo(root);
      const results: Array<{ path: string; ok: boolean; message: string }> = [];
      for (const p of paths) {
        try {
          // Pathspecs are literal, so `[`, `*` and `?` are ordinary file-name characters here.
          if (p.trim().startsWith(":")) throw new ToolError("Pathspec magic is not allowed; pass exact paths.");
          const target = await sandbox.resolveSafePath(p, { root: root ?? repo.root.alias, forWrite: true });
          if (!target.relative || target.relative === ".") throw new ToolError("Restoring the whole project is not allowed; pass specific paths.");
          if (!isInside(target.absolute, repo.top, false)) throw new ToolError(`${target.display} is not in this repository.`);
          if (isAgentPath(target.relative)) throw new ToolError(`${target.display} is server bookkeeping.`);
          const spec = `:(top,literal)${target.relative}`;
          const tracked = nul(await git(repo.top, ["ls-files", "-z", "--", spec], { internal: true }));
          if (!tracked.length) {
            throw new ToolError(
              target.exists
                ? staged
                  ? `${target.display} is not staged or tracked.`
                  : `${target.display} is untracked, so git cannot restore it. Use trash_file to remove it reversibly.`
                : `${target.display} does not exist and is not tracked.`,
            );
          }
          // In a repository without commits there is nothing to restore the index from.
          const args = !staged
            ? ["restore", "--worktree"]
            : (await headSha(repo))
              ? ["restore", "--staged"]
              : ["rm", "--cached", "-r", "-f", "-q"];
          await git(repo.top, [...args, "--", spec, ...excludeSpecs()]);
          results.push({ path: target.display, ok: true, message: staged ? "unstaged" : "restored" });
        } catch (err) {
          results.push({ path: p, ok: false, message: describeError(err) });
        }
      }
      const failed = results.filter((r) => !r.ok).length;
      const res = jsonResult({ results, restored: results.length - failed, failed });
      if (failed === results.length) res.isError = true;
      return res;
    }),
  );

  // ----------------------------------------------------------------- trash_file
  // Gated by readOnly only, not allowDelete: the move into .agent-trash/ is
  // reversible, so it is the safe alternative offered when deletion is disabled.
  server.registerTool(
    "trash_file",
    {
      title: "Move to trash",
      description:
        "Reversibly remove a file or directory by moving it to .agent-trash/<timestamp>/ in the project (ignored by git). Move it back to restore it.",
      inputSchema: {
        path: z.string().min(1).describe("File or directory to trash. Absolute, `alias:rel`, or relative."),
        root: rootArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    safeHandler("trash_file", async ({ path: p, root }) => {
      if (config.readOnly) throw new ToolError("Server is in read-only mode.");
      const target = await sandbox.resolveSafePath(p, { root, mustExist: true, forWrite: true });
      // resolveSafePath follows symlinks; trash a symlink itself, not what it points at.
      let source = target.absolute;
      let relative = target.relative;
      const lexical = lexicalPath(p, root);
      if (lexical && (await fs.lstat(lexical).catch(() => null))?.isSymbolicLink()) {
        const parent = await sandbox.resolveSafePath(path.dirname(lexical), { root, allowRoot: true, forWrite: true });
        source = path.join(parent.absolute, path.basename(lexical));
        relative = parent.relative ? `${parent.relative}/${path.basename(lexical)}` : path.basename(lexical);
        if (sandbox.isDenied(relative)) throw new ToolError(`Access denied: "${p}" matches a sensitive-file pattern.`);
      }
      const segments = relative.split("/");
      if (segments.some((s) => s.toLowerCase() === ".git")) throw new ToolError("Files inside .git cannot be trashed.");
      if (segments[0] === ".agent-trash") throw new ToolError("This is already in the trash.");
      const rootPath = target.root.path;

      // Claim a unique timestamp directory.
      await fs.mkdir(path.join(rootPath, ".agent-trash"), { recursive: true });
      const trashBase = await sandbox.resolveSafePath(path.join(rootPath, ".agent-trash"), { root: target.root.alias, forWrite: true, mustExist: true });
      let stamp = fileTimestamp();
      for (let n = 1; ; n++) {
        try {
          await fs.mkdir(path.join(trashBase.absolute, stamp));
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n > 100) throw err;
          stamp = `${fileTimestamp()}-${n}`;
        }
      }
      const destRel = `.agent-trash/${stamp}/${relative}`;
      const dest = path.join(trashBase.absolute, stamp, ...segments);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      try {
        await fs.rename(source, dest);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
        await fs.cp(source, dest, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
        await fs.rm(source, { recursive: true, force: true });
      }
      await ensureGitExclude(rootPath, ".agent-trash/");
      const alias = target.root.alias;
      return jsonResult({
        trashedPath: `${alias}:${relative}`,
        trashLocation: `${alias}:${destRel}`,
        restoreHint: `To restore, move ${alias}:${destRel} back to ${alias}:${relative}.`,
      });
    }),
  );

  /** Lexical absolute path of user input (before symlink resolution), mirroring the sandbox's parsing. */
  function lexicalPath(input: string, rootRef: string | undefined): string | undefined {
    const raw = input.trim();
    if (path.isAbsolute(raw)) return path.resolve(raw);
    const m = /^([A-Za-z0-9._-]+):(.*)$/s.exec(raw);
    if (m) {
      const r = sandbox.roots.find((x) => x.alias === m[1]);
      if (r) return path.resolve(r.path, m[2] || ".");
    }
    try {
      return path.resolve(sandbox.getRoot(rootRef).path, raw);
    } catch {
      return undefined;
    }
  }
}
