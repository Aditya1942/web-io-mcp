import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isInside } from "../security/sandbox.js";
import { runProcess } from "../util/exec.js";
import { budgetText, truncationMeta } from "../util/format.js";
import { safeGitArgs, untrustedRepoReason } from "../util/git-safe.js";
import { getJob, startJob, type Job } from "../util/jobs.js";
import { ToolError, jsonResult, safeHandler, type ToolContext } from "./common.js";
import { parseGitZ } from "./git.js";
import { isAllowedCommand, jobSummary } from "./shell.js";

export interface Diagnostic {
  file: string;
  line: number;
  column?: number;
  severity: "error" | "warning";
  code?: string;
  message: string;
}

const CHECKERS = ["tsc", "eslint", "ruff", "mypy", "cargo", "go", "gradle"] as const;
type Checker = (typeof CHECKERS)[number];

/** A file in a directory that shows a checker applies there. */
const MARKERS: Record<Checker, RegExp> = {
  tsc: /^tsconfig\.json$/,
  eslint: /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\..+)?)$/,
  ruff: /^(ruff\.toml|\.ruff\.toml|pyproject\.toml)$/,
  mypy: /^(mypy\.ini|\.mypy\.ini)$/,
  cargo: /^Cargo\.toml$/,
  go: /^go\.mod$/,
  gradle: /^gradlew$/,
};

const DEFAULT_GRADLE_TASK = "compileDebugKotlin";

/** Checkers that accept explicit file arguments, and the files they check. */
const FILE_ARG_CHECKERS: Partial<Record<Checker, RegExp>> = {
  eslint: /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/,
  ruff: /\.pyi?$/,
  mypy: /\.pyi?$/,
};

/** Past this many changed files, run the full check and filter instead of passing them (E2BIG). */
const MAX_FILE_ARGS = 500;

/** What a diagnostics job was about, so a later call can parse its output. */
const runs = new WeakMap<
  Job,
  { checker: Checker; base: string; target: string; available: Checker[]; changed?: Set<string>; changedInTarget?: number }
>();

export interface DiagnosticSummary {
  errorCount: number;
  warningCount: number;
  byFile: Record<string, { errors: number; warnings: number }>;
}

/** Error/warning totals overall and per file. */
export function summarizeDiagnostics(diagnostics: Array<Pick<Diagnostic, "file" | "severity">>): DiagnosticSummary {
  const summary: DiagnosticSummary = { errorCount: 0, warningCount: 0, byFile: {} };
  for (const d of diagnostics) {
    const entry = (summary.byFile[d.file] ??= { errors: 0, warnings: 0 });
    if (d.severity === "error") {
      summary.errorCount++;
      entry.errors++;
    } else {
      summary.warningCount++;
      entry.warnings++;
    }
  }
  return summary;
}

/**
 * Repo-relative paths from `git status --porcelain=v1 -z --untracked-files=all`:
 * modified, added, renamed (new name), untracked. Deleted files are dropped since
 * they cannot have diagnostics.
 */
export function parseGitStatusZ(out: string): string[] {
  return parseGitZ(out, "porcelain")
    .filter((e) => !(e.status.includes("D") && !e.status.includes("?")))
    .map((e) => e.path);
}

/**
 * Keep diagnostics for files inside `target` (and, with `changed`, in that set of
 * absolute paths). Returns the kept ones with absolute paths plus what was dropped.
 */
export function filterDiagnostics(
  all: Diagnostic[],
  base: string,
  target: string,
  changed?: ReadonlySet<string>,
): { kept: Array<Diagnostic & { abs: string }>; outsidePath: number; unchanged: number } {
  let outsidePath = 0;
  let unchanged = 0;
  const kept: Array<Diagnostic & { abs: string }> = [];
  for (const d of all) {
    const abs = path.resolve(base, d.file);
    if (!isInside(abs, target, true)) outsidePath++;
    else if (changed && !changed.has(abs)) unchanged++;
    else kept.push({ ...d, abs });
  }
  return { kept, outsidePath, unchanged };
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

const LINE_FORMATS: RegExp[] = [
  // tsc: src/a.ts(3,5): error TS2322: message
  /^(?<file>.+?)\((?<line>\d+),(?<column>\d+)\): (?<severity>error|warning) (?<code>TS\d+): (?<message>.*)$/,
  // Kotlin via Gradle: e: file:///abs/File.kt:10:5 message
  /^(?<severity>[ew]): (?:file:\/\/)?(?<file>\/.+?):(?:\((?<line2>\d+), (?<column2>\d+)\):|(?<line>\d+):(?<column>\d+):?) (?<message>.*)$/,
  // mypy, cargo short, javac: path:line[:col]: error[code]: message
  /^(?<file>[^\s:][^:]*):(?<line>\d+):(?:(?<column>\d+):)? (?<severity>error|warning)(?:\[(?<code>\w+)\])?: (?<message>.*)$/,
  // ruff concise: path:line:col: F401 message
  /^(?<file>[^\s:][^:]*):(?<line>\d+):(?<column>\d+): (?<code>[A-Z]+\d+) (?<message>.*)$/,
  // go vet: [vet: ]./path.go:line:col: message
  /^(?:vet: )?(?<file>[^\s:][^:]*\.go):(?<line>\d+):(?:(?<column>\d+):)? (?<message>.*)$/,
];

const ESLINT_IGNORED = /^File ignored (because of a matching ignore pattern|by default)/;

function decodeFile(file: string): string {
  try {
    return decodeURIComponent(file);
  } catch {
    return file;
  }
}

export function parseDiagnostics(checker: Checker, stdout: string, stderr: string): Diagnostic[] {
  if (checker === "eslint") {
    try {
      const files = JSON.parse(stdout) as Array<{
        filePath: string;
        messages: Array<{ line?: number; column?: number; severity: number; ruleId: string | null; message: string }>;
      }>;
      return files.flatMap((f) =>
        // Explicitly passed files that eslint ignores produce a warning, not a finding.
        f.messages.filter((m) => !(m.ruleId === null && ESLINT_IGNORED.test(m.message))).map((m) => ({
          file: f.filePath,
          line: m.line ?? 1,
          column: m.column,
          severity: m.severity === 2 ? ("error" as const) : ("warning" as const),
          code: m.ruleId ?? undefined,
          message: m.message,
        })),
      );
    } catch {
      return []; // a config error is plain text; the caller shows it raw
    }
  }

  const found = new Map<string, Diagnostic>();
  for (const raw of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    for (const format of LINE_FORMATS) {
      const g = format.exec(raw)?.groups;
      if (!g) continue;
      const column = g.column ?? g.column2;
      const diagnostic: Diagnostic = {
        file: raw.includes("file://") ? decodeFile(g.file!) : g.file!,
        line: Number(g.line ?? g.line2),
        column: column ? Number(column) : undefined,
        severity: g.severity?.startsWith("w") ? "warning" : "error",
        code: g.code,
        message: g.message!,
      };
      found.set(JSON.stringify(diagnostic), diagnostic);
      break;
    }
  }
  return [...found.values()];
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export function registerDiagnosticsTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;
  // Checkers load project config and plugins, which is running project code.
  if (!config.enableShell) return;
  /** Absolute paths of modified, added and untracked files in the repository holding `dir`. */
  async function changedFiles(dir: string): Promise<Set<string>> {
    const run = (args: string[]) =>
      runProcess("git", safeGitArgs(["--no-pager", ...args]), {
        cwd: dir,
        timeoutMs: config.callTimeoutMs,
        maxOutputBytes: 16 * 1024 * 1024,
      }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new ToolError("changedOnly needs git, which is not installed or not on PATH.");
        throw err;
      });
    const top = await run(["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
    if (top.exitCode !== 0) throw new ToolError("changedOnly needs a git repository; this path is not in one.");
    const [topDir = "", gitDir = ""] = top.stdout.trim().split("\n");
    const reason = await untrustedRepoReason(topDir, gitDir, config.roots.map((r) => r.path));
    if (reason) throw new ToolError(reason);
    const status = await run(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (status.exitCode !== 0) throw new ToolError(`git status failed: ${status.stderr.trim()}`);
    const realTop = await fs.realpath(topDir);
    // A planted repository config (core.worktree) must not point the work tree elsewhere.
    if (!isInside(await fs.realpath(dir), realTop, true)) {
      throw new ToolError("The repository's work tree does not contain this path; refusing to use it.");
    }
    const out = new Set<string>();
    for (const rel of parseGitStatusZ(status.stdout)) {
      const abs = path.join(realTop, rel);
      // Never hand a sensitive file to a checker.
      const root = sandbox.rootFor(abs);
      if (root && sandbox.isDenied(path.relative(root.path, abs).split(path.sep).join("/"))) continue;
      out.add(abs);
    }
    return out;
  }

  /** `dir` and its parents, stopping at the project root. */
  function ancestors(dir: string, root: string): string[] {
    const out = [dir];
    while (dir !== root && isInside(dir, root, false)) out.push((dir = path.dirname(dir)));
    return out;
  }

  async function detect(dirs: string[]): Promise<Map<Checker, string>> {
    const found = new Map<Checker, string>();
    for (const dir of dirs) {
      const names = await fs.readdir(dir).catch(() => [] as string[]);
      for (const checker of CHECKERS) {
        if (!found.has(checker) && names.some((n) => MARKERS[checker].test(n))) found.set(checker, dir);
      }
    }
    return found;
  }

  async function localBin(name: string, dirs: string[]): Promise<string> {
    for (const dir of dirs) {
      const bin = path.join(dir, "node_modules", ".bin", name);
      if (await fs.access(bin).then(() => true, () => false)) return bin;
    }
    throw new ToolError(`${name} is not installed in this project (no node_modules/.bin/${name}). Install dependencies first.`);
  }

  async function buildCommand(
    checker: Checker,
    base: string,
    dirs: string[],
    target: string,
    task: string | undefined,
    files?: string[],
  ) {
    const scopeArgs = files?.length ? files.map((f) => path.relative(base, f)) : [path.relative(base, target) || "."];
    switch (checker) {
      case "tsc": {
        // A solution-style tsconfig lists no files; plain --noEmit would check nothing and look clean.
        const tsconfig = await fs.readFile(path.join(base, "tsconfig.json"), "utf8");
        const solution = /"files"\s*:\s*\[\s*\]/.test(tsconfig) && /"references"/.test(tsconfig);
        return { file: await localBin("tsc", dirs), args: [...(solution ? ["-b"] : []), "--noEmit", "--pretty", "false"] };
      }
      case "eslint":
        return { file: await localBin("eslint", dirs), args: ["--format", "json", "--", ...scopeArgs] };
      case "ruff":
        return { file: "ruff", args: ["check", "--output-format", "concise", "--", ...scopeArgs] };
      case "mypy":
        return { file: "mypy", args: ["--no-pretty", "--show-column-numbers", "--no-error-summary", "--", ...scopeArgs] };
      case "cargo":
        return { file: "cargo", args: ["check", "--message-format", "short"] };
      case "go":
        return { file: "go", args: ["vet", "./..."] };
      case "gradle": {
        let name = task ?? DEFAULT_GRADLE_TASK;
        if (!name.includes(":")) {
          // Conventional layout: feature/chat is module :feature:chat.
          for (const dir of dirs) {
            if (dir === base) break;
            const names = await fs.readdir(dir).catch(() => [] as string[]);
            if (names.some((n) => /^build\.gradle(\.kts)?$/.test(n))) {
              name = `:${path.relative(base, dir).split(path.sep).join(":")}:${name}`;
              break;
            }
          }
        }
        return { file: path.join(base, "gradlew"), args: [name, "--console=plain", "--quiet", "--continue"] };
      }
    }
  }

  function report(job: Job, maxResults: number) {
    const { checker, base, target, available, changed, changedInTarget } = runs.get(job)!;
    const summary = { checker, available, ...(changed ? { changedOnly: true, changedFiles: changedInTarget ?? 0 } : {}), ...jobSummary(job) };
    if (job.running) {
      return jsonResult({ ...summary, next: `Still checking. Call diagnostics again with only jobId "${job.id}".` });
    }
    const all = parseDiagnostics(checker, job.streamText("stdout"), job.streamText("stderr"));
    const { kept, outsidePath, unchanged } = filterDiagnostics(all, base, target, changed);
    const inScope = kept
      .map(({ abs, ...d }) => ({ ...d, file: sandbox.display(abs) }))
      .sort((a, b) => a.severity.localeCompare(b.severity));
    const { errorCount, warningCount, byFile } = summarizeDiagnostics(inScope);
    // A failure that yields no diagnostics is a broken setup, not a clean project.
    const unexplained = job.status !== "exited" || (job.exitCode !== 0 && all.length === 0);
    const raw = unexplained
      ? budgetText(job.read(undefined, 256 * 1024).text, {
          maxBytes: 8000,
          fromEnd: true,
          hint: `Showing the end of the output. Call job_log_search with jobId "${job.id}" for the rest.`,
        })
      : undefined;
    return jsonResult({
      ...summary,
      clean: !unexplained && inScope.length === 0,
      errors: errorCount,
      warnings: warningCount,
      summary: { errorCount, warningCount, byFile },
      outsidePath,
      ...(changed ? { unchangedFiles: unchanged } : {}),
      truncated: inScope.length > maxResults,
      diagnostics: inScope.slice(0, maxResults),
      ...(raw ? { rawOutput: raw.text, ...(raw.truncated ? { rawOutputTruncation: truncationMeta(raw) } : {}) } : {}),
    });
  }

  server.registerTool(
    "diagnostics",
    {
      title: "Type and lint errors",
      description: `Run a project's type checker or linter and return errors as file, line, code and message, without raw output. Supports ${CHECKERS.join(", ")}; picks the first one the project uses unless checker is set, and lists the others as available. A slow check returns a jobId: call again with only that jobId. This runs project code such as lint plugins and build scripts.`,
      inputSchema: {
        path: z.string().optional().describe("File or directory to report on (defaults to the root). Also decides which project is checked."),
        root: z.string().optional().describe("Project root alias."),
        checker: z.enum(CHECKERS).optional().describe("Checker to run."),
        gradleTask: z
          .string()
          .regex(/^:?[A-Za-z][\w:.-]*$/)
          .optional()
          .describe(`Gradle task (default ${DEFAULT_GRADLE_TASK}). Modules with flavors need theirs, e.g. compileStagingDebugKotlin.`),
        jobId: z.string().optional().describe("Continue waiting for an earlier diagnostics call."),
        maxResults: z.number().int().min(1).max(2000).default(200).describe("Most diagnostics to return (default 200)."),
        changedOnly: z
          .boolean()
          .default(false)
          .describe(
            "Only report files that git shows as modified, added or untracked. eslint, ruff and mypy are run on just those files; other checkers run as usual and their results are filtered.",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    safeHandler("diagnostics", async ({ path: p, root, checker, gradleTask, jobId, maxResults, changedOnly }) => {
      if (jobId) {
        const job = getJob(jobId);
        if (!job || !runs.has(job)) throw new ToolError(`Unknown diagnostics job "${jobId}". Run diagnostics again.`);
        await job.wait(config.callTimeoutMs);
        return report(job, maxResults);
      }

      const target = await sandbox.resolveSafePath(p ?? (root ? `${sandbox.getRoot(root).alias}:` : ""), {
        mustExist: true,
        allowRoot: true,
        root,
      });
      const isDir = (await fs.stat(target.absolute)).isDirectory();
      const dirs = ancestors(isDir ? target.absolute : path.dirname(target.absolute), target.root.path);
      const found = await detect(dirs);
      const available = CHECKERS.filter((c) => found.has(c));
      const chosen = checker ?? available[0];
      if (!chosen || !found.has(chosen)) {
        throw new ToolError(
          `No ${chosen ?? "supported checker"} config found at or above ${target.display}. ` +
            (available.length ? `Available here: ${available.join(", ")}.` : "Set path to a project directory, or use run_command."),
        );
      }

      const base = found.get(chosen)!;
      let changed: Set<string> | undefined;
      let changedInTarget: number | undefined;
      let files: string[] | undefined;
      if (changedOnly) {
        changed = await changedFiles(base);
        changedInTarget = [...changed].filter((f) => isInside(f, target.absolute, true)).length;
        const accepts = FILE_ARG_CHECKERS[chosen];
        if (accepts) {
          const candidates = [...changed].filter(
            (f) => accepts.test(f) && isInside(f, target.absolute, true) && isInside(f, base, false),
          );
          const existing: string[] = [];
          for (const f of candidates) if (await fs.access(f).then(() => true, () => false)) existing.push(f);
          if (!existing.length) {
            // Same shape as a normal report, so clients need no special case.
            return jsonResult({
              checker: chosen,
              available,
              changedOnly: true,
              changedFiles: changedInTarget,
              clean: true,
              errors: 0,
              warnings: 0,
              summary: { errorCount: 0, warningCount: 0, byFile: {} },
              outsidePath: 0,
              unchangedFiles: 0,
              truncated: false,
              diagnostics: [],
              note: `No changed files under ${target.display} for ${chosen}; nothing was run.`,
            });
          }
          // Too many to pass as arguments: check everything and filter the results.
          if (existing.length <= MAX_FILE_ARGS) files = existing;
        }
      }
      const { file, args } = await buildCommand(chosen, base, dirs, target.absolute, gradleTask, files);
      const name = path.basename(file);
      const forms = [[name, ...args], ["npx", name, ...args], [`./${name}`, ...args]];
      const allowlist = config.shellAllowedCommands;
      if (allowlist.length && !forms.some((argv) => isAllowedCommand(argv, allowlist))) {
        throw new ToolError(`${name} is not in the command allowlist (${allowlist.join(", ")}).`);
      }

      const job = await startJob({
        file,
        args,
        shell: false,
        cwd: base,
        cwdDisplay: sandbox.display(base),
        command: [name, ...args].join(" "),
        timeoutMs: config.shellMaxTimeoutMs,
        logTtlMs: config.jobLogTtlMs,
      }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new ToolError(`${name} is not installed or not on PATH.`);
        throw err;
      });
      runs.set(job, { checker: chosen, base, target: target.absolute, available, changed, changedInTarget });
      await job.wait(config.callTimeoutMs);
      return report(job, maxResults);
    }),
  );
}
