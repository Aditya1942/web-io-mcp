import fs from "node:fs/promises";
import path from "node:path";
import { childEnv, runProcess } from "./exec.js";
import { safeGitArgs } from "./git-safe.js";

async function gitOut(cwd: string, args: string[]): Promise<string | undefined> {
  let res;
  try {
    res = await runProcess("git", safeGitArgs(["--no-pager", ...args]), {
      cwd,
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
      env: childEnv({ GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined }),
    });
  } catch {
    return undefined; // git not installed
  }
  if (res.exitCode !== 0 || res.timedOut) return undefined; // not a repository
  return res.stdout.trim() || undefined;
}

/**
 * Make sure `pattern` (e.g. `.agent/`) is listed in the repository's
 * `info/exclude`, so server bookkeeping directories never show up as untracked
 * files. Internal bookkeeping: the exclude path comes from git for the given root,
 * never from user input. A no-op when the root is not itself the top level of a git
 * repository (so an enclosing repository outside the root is never written to), or
 * git is unavailable.
 */
export async function ensureGitExclude(rootAbs: string, pattern: string): Promise<void> {
  if (!pattern.trim() || /[\r\n]/.test(pattern)) throw new Error("Invalid exclude pattern.");
  const top = await gitOut(rootAbs, ["rev-parse", "--show-toplevel"]);
  if (!top) return;
  const [topReal, rootReal] = await Promise.all([
    fs.realpath(top).catch(() => undefined),
    fs.realpath(rootAbs).catch(() => undefined),
  ]);
  if (!topReal || topReal !== rootReal) return;

  // --git-path handles worktrees (a `.git` file) and $GIT_DIR layouts.
  const rel = await gitOut(rootAbs, ["rev-parse", "--git-path", "info/exclude"]);
  if (!rel) return;
  const excludePath = path.resolve(rootAbs, rel);

  let current = "";
  try {
    current = await fs.readFile(excludePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const wanted = pattern.trim();
  if (current.split(/\r?\n/).some((line) => line.trim() === wanted)) return;

  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  const prefix = current && !current.endsWith("\n") ? "\n" : "";
  await fs.appendFile(excludePath, `${prefix}${wanted}\n`, "utf8");
}
