import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isInside } from "../security/sandbox.js";
import { runProcess } from "../util/exec.js";
import { jobSummary } from "./shell.js";
import { budgetText, stripAnsi, truncationFooter, truncationMeta } from "../util/format.js";
import { safeGitArgs, untrustedRepoReason } from "../util/git-safe.js";
import { startJob } from "../util/jobs.js";
import { READ_ONLY_ANNOTATIONS, ToolError, jsonResult, safeHandler, textResult, type ToolContext } from "./common.js";

const DIFF_DEFAULT_MAX_BYTES = 100 * 1024;

export interface GitStatusEntry {
  /** `XY` for porcelain, `M`/`A`/`R100`/... for name-status. */
  status: string;
  /** Current path, relative to the repository top. */
  path: string;
  /** Original path of a rename or copy. */
  origPath?: string;
}

/**
 * The one parser for git's NUL-separated status listings:
 * - "porcelain": `git status --porcelain=v1 -z` → `XY path\0[orig\0]`; a rename or
 *   copy in the index (X) or the work tree (Y) is followed by the original path.
 * - "name-status": `git diff/show --name-status -z` → `STATUS\0path\0`, or
 *   `R100\0old\0new\0` for renames and copies.
 */
export function parseGitZ(out: string, format: "porcelain" | "name-status"): GitStatusEntry[] {
  const parts = out.split("\0");
  const entries: GitStatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (format === "porcelain") {
      const entry = parts[i]!;
      if (entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const e: GitStatusEntry = { status, path: entry.slice(3) };
      if (/[RC]/.test(status)) e.origPath = parts[++i];
      entries.push(e);
    } else {
      const status = parts[i]!.replace(/^\n+/, "");
      if (!status) continue;
      if (/^[RC]/.test(status)) {
        const origPath = parts[++i];
        const p = parts[++i];
        if (p !== undefined) entries.push({ status, path: p, origPath });
      } else {
        const p = parts[++i];
        if (p !== undefined) entries.push({ status, path: p });
      }
    }
  }
  return entries;
}

export function registerGitTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;

  /** Resolve `path` into a cwd (directory) and an optional pathspec (when it's a file). */
  async function resolveGitTarget(p: string | undefined, root: string | undefined) {
    const target = await sandbox.resolveSafePath(p ?? (root ? `${sandbox.getRoot(root).alias}:` : ""), {
      mustExist: true,
      allowRoot: true,
      root,
    });
    const isDir = (await fs.stat(target.absolute)).isDirectory();
    const cwd = isDir ? target.absolute : path.dirname(target.absolute);
    await assertTrustedRepo(cwd);
    return {
      target,
      cwd,
      pathspec: isDir ? "." : path.basename(target.absolute),
    };
  }

  /** Refuse a repository a client could have planted (see untrustedRepoReason). Non-repos pass; git reports them later. */
  async function assertTrustedRepo(cwd: string): Promise<void> {
    const res = await runProcess("git", safeGitArgs(["rev-parse", "--show-toplevel", "--absolute-git-dir"]), {
      cwd,
      timeoutMs: config.callTimeoutMs,
      maxOutputBytes: 64 * 1024,
    }).catch(() => null);
    if (!res || res.exitCode !== 0) return;
    const [top, gitDir] = res.stdout.trim().split("\n");
    if (!top || !gitDir) return;
    const reason = await untrustedRepoReason(top, gitDir, config.roots.map((r) => r.path));
    if (reason) throw new ToolError(reason);
  }

  /** Pathspecs that hide sensitive files from diffs/logs (e.g. a committed .env). */
  function sensitiveExcludes(): string[] {
    return sandbox.strictDenyPatterns().map((pat) => `:(exclude,glob,icase)**/${pat}`);
  }

  /** True when a repo-relative path (from git output) names a sensitive file. */
  function deniedInRepo(top: string, repoRel: string): boolean {
    if (sandbox.isDenied(repoRel)) return true;
    const abs = path.join(top, repoRel);
    const root = sandbox.rootFor(abs);
    return root ? sandbox.isDenied(path.relative(root.path, abs).split(path.sep).join("/")) : false;
  }

  /** Paths in `git ... --name-status -z` output (both sides of renames and copies). */
  function namesFromStatusZ(out: string): string[] {
    return parseGitZ(out, "name-status").flatMap((e) => (e.origPath !== undefined ? [e.origPath, e.path] : [e.path]));
  }

  /**
   * Exact `:(exclude)` pathspecs for every sensitive file a diff would touch. The
   * pattern excludes alone cannot express the deny list (case-insensitivity, the
   * source-file exemption of broad patterns), so the touched files are listed first
   * and each denied one is excluded by literal path.
   */
  async function deniedExcludes(cwd: string, top: string, listArgs: string[]): Promise<string[]> {
    const out = await git(cwd, listArgs);
    return [...new Set(namesFromStatusZ(out).filter((n) => deniedInRepo(top, n)))].map(
      (n) => `:(exclude,top,literal)${n}`,
    );
  }

  /** Last line of defence: drop any `diff --git` section whose paths are denied. */
  function dropDeniedSections(top: string, diff: string): string {
    const sections = diff.split(/(?=^diff --git )/m);
    return sections
      .filter((section) => {
        const m = /^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/m.exec(section);
        if (!m) return true;
        return !deniedInRepo(top, m[1]!) && !deniedInRepo(top, m[2]!);
      })
      .join("");
  }

  /**
   * Cap output with a continuation hint. `exact` keeps ANSI bytes: diffs, commits and
   * blame show file contents, which must stay byte-exact.
   */
  function budget(out: string, maxBytes: number, hint: string, exact = false): string {
    const b = budgetText(out.trimEnd(), { maxBytes, hint, stripAnsi: !exact });
    return b.text + truncationFooter(truncationMeta(b));
  }

  // Global options only: safeGitArgs puts its hardening `-c` flags before these, all before the subcommand.
  const baseArgs = ["--no-pager", "-c", "core.quotepath=off"];
  // Repository hooks are project code, so they run only where commands may.
  if (!config.enableShell) baseArgs.push("-c", "core.hooksPath=/dev/null");

  /**
   * Repository top level (realpath). It may be above the root (a root inside a
   * monorepo), but `cwd` must be inside it: a planted config with `core.worktree`
   * pointing elsewhere is refused.
   */
  async function repoTopUnchecked(cwd: string): Promise<string> {
    const top = await fs.realpath((await git(cwd, ["rev-parse", "--show-toplevel"])).trim());
    if (!isInside(await fs.realpath(cwd), top, true)) {
      throw new ToolError("The repository's work tree does not contain this path; refusing to use it.");
    }
    return top;
  }

  /** Repository top level, refused when it is above the allowed root. */
  async function repoTop(cwd: string): Promise<string> {
    const top = await repoTopUnchecked(cwd);
    if (!config.roots.some((r) => isInside(top, r.path, true))) {
      throw new ToolError("The repository's top level is outside the allowed roots, so it cannot be changed here.");
    }
    return top;
  }

  /** Full hash of a commit-ish. Keeps options and `rev:path` (which could name a sensitive file) out of git commands. */
  async function commitHash(cwd: string, rev: string): Promise<string> {
    if (/^-|[:\s\0]/.test(rev)) throw new ToolError(`Invalid revision "${rev}". Use a commit hash, branch, tag, or a form like HEAD~2.`);
    return (
      await git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]).catch(() => {
        throw new ToolError(`Unknown revision "${rev}".`);
      })
    ).trim();
  }

  async function git(cwd: string, args: string[]): Promise<string> {
    const res = await runProcess(
      "git",
      safeGitArgs([...baseArgs, ...args]),
      {
        cwd,
        timeoutMs: config.callTimeoutMs,
        maxOutputBytes: config.maxOutputBytes,
        env: undefined,
      },
    ).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new ToolError("git is not installed or not on PATH.");
      throw err;
    });
    if (res.timedOut) throw new ToolError(`git ${args[0]} timed out after ${config.callTimeoutMs / 1000}s.`);
    if (res.exitCode !== 0) {
      const msg = res.stderr.trim() || `exit code ${res.exitCode}`;
      if (/not a git repository/i.test(msg)) throw new ToolError("Not a git repository.");
      throw new ToolError(`git ${args[0]} failed: ${msg}`);
    }
    return res.stdoutTruncated ? `${res.stdout}\n... output truncated` : res.stdout;
  }

  const pathArg = z
    .string()
    .optional()
    .describe("Repository directory or a file inside it (defaults to the root). Absolute, `alias:rel`, or relative.");
  const rootArg = z.string().optional().describe("Project root alias.");

  server.registerTool(
    "git_status",
    {
      title: "Git status",
      description: "Show `git status --short --branch` for a repository inside an allowed root.",
      inputSchema: { path: pathArg, root: rootArg },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("git_status", async ({ path: p, root }) => {
      const { cwd, target } = await resolveGitTarget(p, root);
      const out = await git(cwd, ["status", "--short", "--branch"]);
      return textResult(`git status (${target.display})\n${budget(out, config.maxOutputBytes, "Status truncated; pass a narrower path.") || "(clean)"}`);
    }),
  );

  server.registerTool(
    "git_diff",
    {
      title: "Git diff",
      description:
        "Show `git diff` of unstaged changes (or staged changes with staged=true), optionally limited to a file or directory. Large diffs are truncated.",
      inputSchema: {
        path: pathArg,
        root: rootArg,
        staged: z.boolean().default(false).describe("Show staged (index) changes instead of the working tree."),
        maxBytes: z
          .number()
          .int()
          .min(1024)
          .max(Math.max(1024, config.maxOutputBytes))
          .default(Math.max(1024, Math.min(DIFF_DEFAULT_MAX_BYTES, config.maxOutputBytes)))
          .describe("Truncate the diff after this many bytes (default 100 KB)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("git_diff", async ({ path: p, root, staged, maxBytes }) => {
      const { cwd, pathspec, target } = await resolveGitTarget(p, root);
      const top = await repoTopUnchecked(cwd);
      const mode = ["--no-ext-diff", "--no-textconv", ...(staged ? ["--staged"] : [])];
      const excludes = [
        ...sensitiveExcludes(),
        ...(await deniedExcludes(cwd, top, ["diff", ...mode, "--name-status", "-z", "--", pathspec, ...sensitiveExcludes()])),
      ];
      const out = dropDeniedSections(top, await git(cwd, ["diff", ...mode, "--", pathspec, ...excludes]));
      if (!out.trim()) return textResult(`No ${staged ? "staged" : "unstaged"} changes (${target.display}).`);

      const stat = await git(cwd, ["diff", ...mode, "--stat", "--", pathspec, ...excludes]);
      const body = budget(out, maxBytes, "Diff truncated at maxBytes; narrow with path or raise maxBytes.", true);
      return textResult(`git diff${staged ? " --staged" : ""} (${target.display})\n${stat.trimEnd()}\n\n${body}`);
    }),
  );

  server.registerTool(
    "git_log",
    {
      title: "Git log",
      description: "Show recent commits as `git log --oneline` (default 15, max 50), optionally for a path.",
      inputSchema: {
        path: pathArg,
        root: rootArg,
        limit: z.number().int().min(1).max(50).default(15).describe("Number of commits (default 15, max 50)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("git_log", async ({ path: p, root, limit }) => {
      const { cwd, pathspec, target } = await resolveGitTarget(p, root);
      const args = ["log", "--oneline", "--decorate=short", "-n", String(limit)];
      if (pathspec !== ".") args.push("--", pathspec);
      let out: string;
      try {
        out = await git(cwd, args);
      } catch (err) {
        if (err instanceof ToolError && /does not have any commits/i.test(err.message)) {
          return textResult(`No commits yet (${target.display}).`);
        }
        throw err;
      }
      return textResult(`git log (${target.display})\n${budget(out, config.maxOutputBytes, "Log truncated; lower limit.") || "(no commits)"}`);
    }),
  );

  server.registerTool(
    "git_show",
    {
      title: "Git show",
      description: "Show one commit: author, date, message, changed files and diff, optionally limited to a file or directory.",
      inputSchema: {
        rev: z.string().min(1).max(300).default("HEAD").describe("Commit hash, branch, tag, or HEAD~n (default HEAD)."),
        path: pathArg,
        root: rootArg,
        maxBytes: z.number().int().min(1024).max(Math.max(1024, config.maxOutputBytes)).default(Math.max(1024, Math.min(DIFF_DEFAULT_MAX_BYTES, config.maxOutputBytes))),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("git_show", async ({ rev, path: p, root, maxBytes }) => {
      const { cwd, pathspec } = await resolveGitTarget(p, root);
      const top = await repoTopUnchecked(cwd);
      const hash = await commitHash(cwd, rev);
      const showArgs = ["show", "--no-ext-diff", "--no-textconv"];
      const excludes = [
        ...sensitiveExcludes(),
        ...(await deniedExcludes(cwd, top, [...showArgs, "--name-status", "-z", "--format=", hash, "--", pathspec, ...sensitiveExcludes()])),
      ];
      const out = dropDeniedSections(top, await git(cwd, [...showArgs, "--stat", "--patch", hash, "--", pathspec, ...excludes]));
      // With a pathspec git prints nothing for a commit that does not touch it.
      if (!out.trim()) return textResult(`${(await git(cwd, ["show", "--no-patch", hash])).trimEnd()}\n(no changes under this path)`);
      return textResult(budget(out, maxBytes, "Commit truncated at maxBytes; narrow with path or raise maxBytes.", true));
    }),
  );

  server.registerTool(
    "git_blame",
    {
      title: "Git blame",
      description: "Show which commit, author and date last changed each line of a file. Use startLine and endLine to limit it.",
      inputSchema: {
        path: z.string().describe("File to blame. Absolute, `alias:rel`, or relative."),
        root: rootArg,
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
        rev: z.string().min(1).max(300).optional().describe("Blame the file as of this commit."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("git_blame", async ({ path: p, root, startLine, endLine, rev }) => {
      const { cwd, pathspec, target } = await resolveGitTarget(p, root);
      if (pathspec === ".") throw new ToolError(`${target.display} is a directory; pass a file.`);
      const args = ["blame", "--no-textconv", "--date=short"];
      if (startLine !== undefined || endLine !== undefined) args.push("-L", `${startLine ?? 1},${endLine ?? ""}`);
      if (rev) args.push(await commitHash(cwd, rev));
      const out = await git(cwd, [...args, "--", pathspec]);
      return textResult(`git blame (${target.display})\n${budget(out, config.maxOutputBytes, "Blame truncated; use startLine/endLine.", true)}`);
    }),
  );

  server.registerTool(
    "git_branch",
    {
      title: "Git branches",
      description: config.readOnly
        ? "List local and remote branches, most recent first."
        : "List branches (most recent first), create one and switch to it, or switch to an existing one. Git refuses a switch that would overwrite uncommitted changes.",
      inputSchema: {
        action: z.enum(config.readOnly ? ["list"] : ["list", "create", "switch"]).default("list"),
        name: z.string().min(1).max(200).optional().describe("Branch name, for create and switch."),
        from: z.string().min(1).max(300).optional().describe("Start point for create (default: current commit)."),
        path: pathArg,
        root: rootArg,
      },
      annotations: { readOnlyHint: config.readOnly, destructiveHint: false, idempotentHint: config.readOnly, openWorldHint: false },
    },
    safeHandler("git_branch", async ({ action, name, from, path: p, root }) => {
      const { cwd } = await resolveGitTarget(p, root);
      if (action === "list") {
        const format = "%(if)%(HEAD)%(then)* %(else)  %(end)%(refname:short)  %(committerdate:short)  %(objectname:short)  %(contents:subject)";
        const out = await git(cwd, ["branch", "--all", "--sort=-committerdate", `--format=${format}`]);
        return textResult(out.trimEnd() || "(no branches yet)");
      }
      if (!name) throw new ToolError(`name is required to ${action} a branch.`);
      if (name.startsWith("-")) throw new ToolError(`Invalid branch name "${name}".`);
      const top = await repoTop(cwd);
      if (action === "create") {
        await git(top, ["switch", "--create", name, ...(from ? [await commitHash(top, from)] : [])]);
        return textResult(`Created and switched to ${name}.`);
      }
      await git(top, ["switch", name]);
      return textResult(`Switched to ${name}.`);
    }),
  );

  if (config.readOnly) return;
  server.registerTool(
    "git_commit",
    {
      title: "Git commit",
      description:
        "Commit changes locally; never pushes. With paths, stages and commits exactly those files or directories (deletions included) and leaves other staged work alone. Without paths, commits what is already staged. Sensitive files such as .env are never added. " +
        (config.enableShell
          ? "Repository hooks run; if they are slow the result has a jobId to follow with job_output."
          : "Repository hooks are skipped because command execution is disabled."),
      inputSchema: {
        message: z.string().trim().min(1).max(20_000).describe("Commit message."),
        paths: z.array(z.string()).min(1).max(1000).optional().describe("Files or directories to commit; pass the project directory for everything."),
        path: pathArg,
        root: rootArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safeHandler("git_commit", async ({ message, paths, path: p, root }) => {
      const { cwd } = await resolveGitTarget(p, root);
      const top = await repoTop(cwd);
      let specs: string[] = [];
      if (paths) {
        for (const item of paths) {
          const target = await sandbox.resolveSafePath(item, { root, allowRoot: true, forWrite: true });
          if (!isInside(target.absolute, top, true)) throw new ToolError(`${target.display} is not in this repository.`);
          specs.push(`:(top,literal)${path.relative(top, target.absolute)}`);
        }
        specs = ["--", ...specs, ...sensitiveExcludes()];
        // Exclude, by exact path, every sensitive file under the given paths (tracked or not).
        const candidates = (await git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", ...specs]))
          .split("\0")
          .filter(Boolean);
        const denied = [...new Set(candidates.filter((f) => deniedInRepo(top, f)))];
        specs.push(...denied.map((f) => `:(exclude,top,literal)${f}`));
        await git(top, ["add", "--all", ...specs]);
      }
      const staged = (await git(top, ["diff", "--cached", "--name-only", "-z", ...specs])).split("\0").filter(Boolean);
      if (!staged.length) throw new ToolError(paths ? "Nothing to commit under those paths." : "Nothing is staged; pass paths to choose what to commit.");
      const sensitive = staged.filter((f) => deniedInRepo(top, f));
      if (sensitive.length) throw new ToolError(`Refusing to commit staged sensitive files: ${sensitive.join(", ")}. Unstage them first.`);

      // Through the job runner because hooks may run tests for minutes.
      const job = await startJob({
        file: "git",
        args: safeGitArgs([...baseArgs, "commit", `--message=${message}`, ...(paths ? ["--only", ...specs] : [])]),
        shell: false,
        cwd: top,
        cwdDisplay: sandbox.display(top),
        command: "git commit",
        timeoutMs: config.enableShell ? config.shellTimeoutMs : config.callTimeoutMs,
        logTtlMs: config.jobLogTtlMs,
      });
      await job.wait(config.callTimeoutMs + (config.enableShell ? 0 : 3000));
      if (job.running) {
        return jsonResult({ ...jobSummary(job), next: `Hooks are still running. Call job_output with jobId "${job.id}".` });
      }
      const output = stripAnsi(job.read(undefined, 8000).text).trim();
      if (job.exitCode !== 0) throw new ToolError(`git commit failed; the changes are still staged.\n${output}`);
      return textResult(`Committed ${(await git(top, ["rev-parse", "--short", "HEAD"])).trim()} (${staged.length} file${staged.length === 1 ? "" : "s"})\n${output}`);
    }),
  );
}
