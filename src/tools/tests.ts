import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { isInside } from "../security/sandbox.js";
import { budgetText } from "../util/format.js";
import { getJob, startJob, type Job } from "../util/jobs.js";
import { TEST_RUNNERS, parseTestOutput, type TestFailure, type TestReport, type TestRunner } from "../util/test-parsers.js";
import { ToolError, jsonResult, safeHandler, type ToolContext } from "./common.js";
import { isAllowedCommand } from "./shell.js";

// ---------------------------------------------------------------------------
// Runner detection
// ---------------------------------------------------------------------------

/** `dir` and its parents, stopping at (and including) `root`. */
export function ancestors(dir: string, root: string): string[] {
  const out = [dir];
  while (dir !== root && isInside(dir, root, false)) out.push((dir = path.dirname(dir)));
  return out;
}

const readText = (file: string) => fs.readFile(file, "utf8").catch(() => "");
const exists = (file: string) => fs.access(file).then(() => true, () => false);

/** Runners whose marker files are in `dir`, in priority order. */
export async function runnersIn(dir: string): Promise<TestRunner[]> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const has = (re: RegExp) => names.some((n) => re.test(n));
  const found: TestRunner[] = [];

  let pkg: { dependencies?: object; devDependencies?: object; scripts?: Record<string, string>; jest?: unknown } = {};
  if (names.includes("package.json")) {
    try {
      pkg = JSON.parse(await readText(path.join(dir, "package.json"))) ?? {};
    } catch {
      pkg = {};
    }
  }
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const scripts = Object.values(pkg.scripts ?? {}).join("\n");
  if (has(/^vitest\.(config|workspace)\.[cm]?[jt]s$/) || "vitest" in deps || /\bvitest\b/.test(scripts)) found.push("vitest");
  if (has(/^jest\.config\.([cm]?[jt]s|json)$/) || pkg.jest !== undefined || "jest" in deps || /\bjest\b/.test(scripts)) found.push("jest");

  let pytest = has(/^(pytest\.ini|conftest\.py)$/);
  if (!pytest && names.includes("pyproject.toml")) pytest = /^\[tool\.pytest/m.test(await readText(path.join(dir, "pyproject.toml")));
  if (!pytest && names.includes("setup.cfg")) pytest = /^\[tool:pytest\]/m.test(await readText(path.join(dir, "setup.cfg")));
  if (!pytest && names.includes("tox.ini")) pytest = /^\[pytest\]/m.test(await readText(path.join(dir, "tox.ini")));
  if (pytest) found.push("pytest");

  if (names.includes("go.mod")) found.push("go");
  if (names.includes("Cargo.toml")) found.push("cargo");
  if (has(/^(gradlew|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/)) found.push("gradle");
  return found;
}

/**
 * The nearest directory (walking up from `startDir` to `root`) with a test runner.
 * With `wanted`, the nearest directory where that runner applies.
 */
export async function detectTestRunner(
  startDir: string,
  root: string,
  wanted?: TestRunner,
): Promise<{ runner: TestRunner; dir: string; available: TestRunner[] } | undefined> {
  const available = new Set<TestRunner>();
  let hit: { runner: TestRunner; dir: string } | undefined;
  for (const dir of ancestors(startDir, root)) {
    const here = await runnersIn(dir);
    here.forEach((r) => available.add(r));
    if (!hit) {
      const runner = wanted ? here.find((r) => r === wanted) : here[0];
      if (runner) hit = { runner, dir };
    }
  }
  return hit && { ...hit, available: TEST_RUNNERS.filter((r) => available.has(r)) };
}

// ---------------------------------------------------------------------------
// Re-running failures
// ---------------------------------------------------------------------------

/** Failures of the last completed run per project directory and runner. Per process, like jobs. */
const lastFailures = new Map<string, TestFailure[]>();
const failureKey = (dir: string, runner: TestRunner) => `${dir}\0${runner}`;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const unique = <T>(xs: T[]) => [...new Set(xs)];

/** Directories agents keep for themselves; runs skip them. */
const AGENT_DIRS = [".agent-trash", ".agent"];
const agentDirsIn = async (dir: string) => {
  const found: string[] = [];
  for (const d of AGENT_DIRS) if (await exists(path.join(dir, d))) found.push(d);
  return found;
};

/**
 * A -t pattern matching exactly the given failures. jest matches it against the
 * full name joined with spaces; vitest uses " > " (newer) or " " (older) and may
 * prefix the file, so its pattern anchors the end and a word start instead of `^`.
 */
export function rerunPattern(runner: "vitest" | "jest", failed: TestFailure[]): string | undefined {
  const names = unique(failed.filter((f) => f.name !== f.file).map((f) => f.name).filter((n) => n && !path.isAbsolute(n)));
  if (!names.length) return undefined;
  const alts = names.map((n) => n.split(" > ").map(escapeRegex).join(runner === "jest" ? " " : "(?: > | )"));
  return runner === "jest" ? `^(?:${alts.join("|")})$` : `(?:^|\\s)(?:${alts.join("|")})$`;
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

interface RunMeta {
  runner: TestRunner;
  /** Directory the runner was detected in (failure memory key). */
  dir: string;
  cwd: string;
  rootPath: string;
  command: string;
  tmpDir?: string;
  jsonFile?: string;
  junitDirs?: string[];
  notes: string[];
  result?: Promise<Record<string, unknown>>;
}

/** What a test job was about, so a later call with its jobId can parse its output. */
const runs = new WeakMap<Job, RunMeta>();

const SAFE_TEXT = /^[^\0-\x1f\x7f]*$/;

export function registerTestTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;
  // Test runners execute project code, so they need command execution enabled, like diagnostics.
  if (!config.enableShell) return;

  async function localBin(name: string, dirs: string[]): Promise<string> {
    for (const dir of dirs) {
      const bin = path.join(dir, "node_modules", ".bin", name);
      if (await exists(bin)) return bin;
    }
    throw new ToolError(`${name} is not installed in this project (no node_modules/.bin/${name}). Install dependencies first.`);
  }

  async function pytestBin(dirs: string[]): Promise<string> {
    for (const dir of dirs) {
      for (const venv of [".venv", "venv"]) {
        const bin = path.join(dir, venv, "bin", "pytest");
        if (await exists(bin)) return bin;
      }
    }
    return "pytest";
  }

  async function junitFiles(dirs: string[], since: number): Promise<string[]> {
    const files: Array<{ file: string; mtime: number }> = [];
    const walk = async (dir: string, depth: number) => {
      if (files.length >= 500 || depth > 3) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full, depth + 1);
        else if (e.isFile() && e.name.endsWith(".xml")) {
          const st = await fs.stat(full).catch(() => undefined);
          if (st) files.push({ file: full, mtime: st.mtimeMs });
        }
      }
    };
    for (const dir of dirs) await walk(dir, 0);
    // Prefer results this run wrote; an up-to-date test task leaves only older (still valid) ones.
    const fresh = files.filter((f) => f.mtime >= since - 2000);
    const chosen = fresh.length ? fresh : files;
    return Promise.all(chosen.map((f) => readText(f.file)));
  }

  /** Directories that may hold Gradle JUnit XML for a module (and its submodules when it is the build root). */
  async function gradleResultDirs(moduleDir: string, isBuildRoot: boolean): Promise<string[]> {
    const dirs = [path.join(moduleDir, "build", "test-results")];
    if (!isBuildRoot) return dirs;
    const level = async (dir: string) =>
      (await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "build" && e.name !== "node_modules")
        .map((e) => path.join(dir, e.name));
    for (const child of await level(moduleDir)) {
      dirs.push(path.join(child, "build", "test-results"));
      for (const grandchild of await level(child)) dirs.push(path.join(grandchild, "build", "test-results"));
    }
    return dirs;
  }

  interface Built {
    file: string;
    args: string[];
    cwd: string;
    display: string[];
    tmpDir?: string;
    jsonFile?: string;
    junitDirs?: string[];
  }

  async function buildCommand(
    runner: TestRunner,
    dir: string,
    rootPath: string,
    target: { absolute: string; isDir: boolean },
    filter: string | undefined,
    failed: TestFailure[] | undefined,
    notes: string[],
  ): Promise<Built> {
    const dirs = ancestors(dir, rootPath);
    const rel = path.relative(dir, target.absolute).split(path.sep).join("/");
    if (rel.startsWith("-")) throw new ToolError("path must not start with '-'.");
    const relFile = (f: string | undefined) => (f ? path.relative(dir, path.resolve(dir, f)).split(path.sep).join("/") : undefined);

    switch (runner) {
      case "vitest":
      case "jest": {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "run-tests-"));
        const jsonFile = path.join(tmpDir, "report.json");
        const args =
          runner === "vitest"
            ? ["run", "--reporter=json", `--outputFile=${jsonFile}`]
            : ["--ci", "--watchAll=false", "--json", `--outputFile=${jsonFile}`];
        const display = runner === "vitest" ? ["run", "--reporter=json", "--outputFile=<tmp>"] : ["--ci", "--watchAll=false", "--json", "--outputFile=<tmp>"];
        let positional: string[] = rel ? [rel] : [];
        let pattern = filter;
        if (failed) {
          positional = unique(failed.map((f) => relFile(f.file)).filter((f): f is string => !!f && !f.startsWith("..")));
          pattern = rerunPattern(runner, failed);
        }
        // jest treats positionals as regexes; vitest as path substrings.
        if (runner === "jest") positional = positional.map(escapeRegex);
        // Agent scratch directories (deleted files, notes) must never be collected as tests.
        const excludes =
          runner === "vitest"
            ? AGENT_DIRS.map((d) => `--exclude=**/${d}/**`)
            : (await agentDirsIn(dir)).length
              ? await jestIgnoreArgs(dir, notes)
              : [];
        const tail = [...excludes, ...(pattern ? ["-t", pattern] : []), ...positional];
        return {
          file: await localBin(runner, dirs),
          args: [...args, ...tail],
          cwd: dir,
          display: [...display, ...tail],
          tmpDir,
          jsonFile,
        };
      }
      case "pytest": {
        const args = ["-rfEs", "--color=no", ...(await agentDirsIn(dir)).map((d) => `--ignore=${d}`), ...(failed ? ["--lf"] : filter ? ["-k", filter] : []), ...(rel ? [rel] : [])];
        return { file: await pytestBin(dirs), args, cwd: dir, display: args };
      }
      case "go": {
        let pkg = "./...";
        if (rel) {
          const pkgDir = target.isDir ? rel : path.posix.dirname(rel);
          pkg = target.isDir ? `./${rel}/...` : pkgDir === "." ? "." : `./${pkgDir}`;
        }
        let run = filter;
        if (failed) {
          const names = unique(
            failed.map((f) => /(?:^|\.)((?:Test|Example|Benchmark|Fuzz)\w*)(?:\/.*)?$/.exec(f.name)?.[1]).filter((n): n is string => !!n),
          );
          run = names.length ? `^(${names.join("|")})$` : undefined;
        }
        const args = ["test", "-json", ...(run ? ["-run", run] : []), pkg];
        return { file: "go", args, cwd: dir, display: args };
      }
      case "cargo": {
        const args = ["test"];
        const testFile = /^tests\/([\w-]+)\.rs$/.exec(rel);
        if (testFile) args.push("--test", testFile[1]!);
        else if (rel) notes.push("cargo cannot narrow tests to a path; ran the whole package. Use filter to narrow by test name.");
        if (failed) {
          const names = unique(failed.map((f) => f.name).filter((n) => /^[\w:]+$/.test(n)));
          if (names.length) args.push("--", "--exact", ...names);
        } else if (filter) args.push("--", filter);
        return { file: "cargo", args, cwd: dir, display: args };
      }
      case "gradle": {
        // Run from the build root (gradlew or settings.gradle); a nested module gets its own task path.
        let buildRoot = dir;
        for (const d of dirs) {
          const names = await fs.readdir(d).catch(() => [] as string[]);
          if (names.includes("gradlew")) {
            buildRoot = d;
            break;
          }
        }
        if (buildRoot === dir) {
          for (const d of dirs) {
            const names = await fs.readdir(d).catch(() => [] as string[]);
            if (names.some((n) => /^settings\.gradle(\.kts)?$/.test(n))) {
              buildRoot = d;
              break;
            }
          }
        }
        const modulePath = path.relative(buildRoot, dir);
        const task = modulePath ? `:${modulePath.split(path.sep).join(":")}:test` : "test";
        const selectors: string[] = [];
        if (failed) {
          const classes = unique(failed.map((f) => /^(\S+) > /.exec(f.name)?.[1]).filter((c): c is string => !!c));
          for (const c of classes) selectors.push("--tests", c);
        } else if (filter) selectors.push("--tests", filter);
        else if (!target.isDir && /\.(kt|java|groovy|scala)$/.test(rel)) {
          selectors.push("--tests", `*${path.basename(rel).replace(/\.\w+$/, "")}`);
        } else if (rel) notes.push("Gradle narrows by module, not directory; ran the module's tests.");
        const wrapper = path.join(buildRoot, "gradlew");
        const args = [task, "--console=plain", "--continue", ...selectors];
        return {
          file: (await exists(wrapper)) ? wrapper : "gradle",
          args,
          cwd: buildRoot,
          display: args,
          junitDirs: await gradleResultDirs(dir, buildRoot === dir),
        };
      }
    }
  }

  async function showFile(file: string | undefined, meta: RunMeta): Promise<string | undefined> {
    if (!file) return undefined;
    const abs = path.isAbsolute(file) ? file : path.resolve(meta.cwd, file);
    if (isInside(abs, meta.rootPath, false) && (await exists(abs))) return sandbox.display(abs);
    // Never echo absolute paths from outside the project; Gradle and go often give bare file names.
    return path.isAbsolute(file) ? path.basename(file) : file;
  }

  async function finishRun(job: Job, meta: RunMeta): Promise<Record<string, unknown>> {
    let json: string | undefined;
    if (meta.jsonFile) json = await fs.readFile(meta.jsonFile, "utf8").catch(() => undefined);
    if (meta.tmpDir) await fs.rm(meta.tmpDir, { recursive: true, force: true }).catch(() => {});
    const junitXml = meta.junitDirs ? await junitFiles(meta.junitDirs, job.startedAt) : undefined;
    const stdout = job.streamText("stdout");
    const stderr = job.streamText("stderr");
    const report: TestReport = parseTestOutput(meta.runner, stdout, stderr, job.exitCode, { json, junitXml });

    const notes = [...meta.notes];
    if (job.status === "timed_out" || job.status === "stopped") {
      report.status = "error";
      notes.push(job.status === "timed_out" ? `Timed out after ${job.durationMs}ms; raise timeoutMs.` : "The test job was stopped.");
    }
    if (report.status === "passed" || report.status === "failed") lastFailures.set(failureKey(meta.dir, meta.runner), report.failures);

    const failures = await Promise.all(
      report.failures.map(async (f) => ({
        ...f,
        // A file-level failure is named by its path; never echo a host path.
        name: path.isAbsolute(f.name) ? ((await showFile(f.name, meta)) ?? f.name) : f.name,
        file: await showFile(f.file, meta),
      })),
    );
    const needsTail = report.status === "error" || (report.status !== "passed" && failures.length === 0);
    const tail = needsTail ? budgetText(`${stdout}\n${stderr}`.trim(), { maxLines: 40, maxBytes: 8000, fromEnd: true }).text : undefined;
    return {
      runner: report.runner,
      status: report.status,
      passed: report.passed,
      failed: report.failed,
      skipped: report.skipped,
      durationMs: report.durationMs ?? job.durationMs,
      failures: failures.map((f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined))),
      ...(report.failed > failures.length ? { failuresShown: failures.length } : {}),
      command: meta.command,
      cwd: sandbox.display(meta.cwd),
      exitCode: job.exitCode,
      jobId: job.id,
      ...(notes.length ? { notes } : {}),
      ...(tail ? { outputTail: tail } : {}),
    };
  }

  async function report(job: Job) {
    const meta = runs.get(job)!;
    if (job.running) {
      return jsonResult({
        status: "running",
        jobId: job.id,
        runner: meta.runner,
        elapsedMs: job.durationMs,
        command: meta.command,
        hint: `Tests are still running. Call run_tests again with only jobId "${job.id}" to wait for the result.`,
      });
    }
    meta.result ??= finishRun(job, meta);
    return jsonResult(await meta.result);
  }

  const text = (what: string) =>
    z
      .string()
      .min(1)
      .max(500)
      .regex(SAFE_TEXT, `${what} must not contain control characters.`)
      .refine((s) => !s.startsWith("-"), `${what} must not start with '-'.`);

  server.registerTool(
    "run_tests",
    {
      title: "Run tests",
      description: `Run a project's tests and return pass/fail/skip counts and each failure's name, file, line and message instead of raw output. Detects ${TEST_RUNNERS.join(", ")} from project files at or above path. Narrow with path (file or directory) and filter (test name pattern); failedOnly re-runs what failed last time. A run longer than waitMs returns status "running" and a jobId: call again with only that jobId. This runs project code.`,
      inputSchema: {
        path: z.string().optional().describe("Test file or directory to run (defaults to the root). Also decides which project is used."),
        root: z.string().optional().describe("Project root alias."),
        runner: z.enum(TEST_RUNNERS).optional().describe("Test runner to use instead of auto-detection."),
        filter: text("filter")
          .optional()
          .describe("Test name pattern: vitest/jest -t, pytest -k, go -run, cargo name filter, gradle --tests."),
        failedOnly: z.boolean().optional().describe("Re-run only the tests that failed in the previous run of this project and runner."),
        jobId: z.string().optional().describe("Continue waiting for an earlier run_tests call."),
        waitMs: z
          .number()
          .int()
          .min(0)
          .max(config.callTimeoutMs)
          .default(config.callTimeoutMs)
          .describe(`How long to wait before returning a jobId (max and default ${config.callTimeoutMs}).`),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(config.shellMaxTimeoutMs)
          .optional()
          .describe(`Kill the test run after this many ms (default ${config.shellTimeoutMs}).`),
      },
      // Not read-only: tests write caches, snapshots and build output. Not destructive by intent, and
      // not idempotent: results can change between runs and failedOnly depends on the previous run.
      // Open world, like diagnostics: go, cargo and the Gradle wrapper may download dependencies and
      // test code itself can reach the network.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    safeHandler("run_tests", async ({ path: p, root, runner, filter, failedOnly, jobId, waitMs, timeoutMs }) => {
      if (jobId) {
        const job = getJob(jobId);
        if (!job || !runs.has(job)) throw new ToolError(`Unknown run_tests job "${jobId}". Run the tests again.`);
        await job.wait(waitMs);
        return report(job);
      }

      const target = await sandbox.resolveSafePath(p ?? (root ? `${sandbox.getRoot(root).alias}:` : ""), {
        mustExist: true,
        allowRoot: true,
        root,
      });
      const isDir = (await fs.stat(target.absolute)).isDirectory();
      const startDir = isDir ? target.absolute : path.dirname(target.absolute);
      const found = await detectTestRunner(startDir, target.root.path, runner);
      if (!found) {
        const any = runner ? await detectTestRunner(startDir, target.root.path) : undefined;
        throw new ToolError(
          `No ${runner ?? "supported test runner"} project found at or above ${target.display}. ` +
            (any ? `Available here: ${any.available.join(", ")}.` : `Supported: ${TEST_RUNNERS.join(", ")}. Set path to a project directory or pass runner.`),
        );
      }

      const notes: string[] = [];
      let failed: TestFailure[] | undefined;
      if (failedOnly) {
        const previous = lastFailures.get(failureKey(found.dir, found.runner));
        if (found.runner === "pytest") failed = previous ?? []; // pytest --lf keeps its own record
        else if (previous?.length) failed = previous;
        else notes.push(previous ? "The previous run had no failures; ran all tests." : "No previous failures known for this project; ran all tests.");
      }

      const built = await buildCommand(found.runner, found.dir, target.root.path, { absolute: target.absolute, isDir }, filter, failed, notes);
      const name = path.basename(built.file);
      const forms = [[name, ...built.args], ["npx", name, ...built.args], [`./${name}`, ...built.args]];
      const allowlist = config.shellAllowedCommands;
      if (allowlist.length && !forms.some((argv) => isAllowedCommand(argv, allowlist))) {
        if (built.tmpDir) await fs.rm(built.tmpDir, { recursive: true, force: true });
        throw new ToolError(`${name} is not in the command allowlist (${allowlist.join(", ")}).`);
      }

      const command = [name, ...built.display].map((a) => (/[\s"'$`\\|&;<>()*?]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a)).join(" ");
      const job = await startJob({
        file: built.file,
        args: built.args,
        shell: false, // argv only: filter and path are never interpreted by a shell
        cwd: built.cwd,
        cwdDisplay: sandbox.display(built.cwd),
        command,
        timeoutMs: timeoutMs ?? config.shellTimeoutMs,
      }).catch(async (err: NodeJS.ErrnoException) => {
        if (built.tmpDir) await fs.rm(built.tmpDir, { recursive: true, force: true });
        if (err.code === "ENOENT") throw new ToolError(`${name} is not installed or not on PATH.`);
        throw err;
      });
      runs.set(job, {
        runner: found.runner,
        dir: found.dir,
        cwd: built.cwd,
        rootPath: target.root.path,
        command,
        tmpDir: built.tmpDir,
        jsonFile: built.jsonFile,
        junitDirs: built.junitDirs,
        notes,
      });
      // Parse and clean up the temp report as soon as the run ends, even if no one asks for it again.
      void job.done.then(() => {
        const meta = runs.get(job);
        if (meta) meta.result ??= finishRun(job, meta);
      });
      await job.wait(waitMs);
      return report(job);
    }),
  );
}

/**
 * `--testPathIgnorePatterns` replaces the project's own setting rather than adding to
 * it, so the agent directories are added only when the project's ignores are known:
 * none configured (jest's default is `/node_modules/`), or a JSON list to merge with.
 */
async function jestIgnoreArgs(dir: string, notes: string[]): Promise<string[]> {
  const agent = AGENT_DIRS.map((d) => `/${escapeRegex(d)}/`);
  let configured: string[] | undefined = undefined;
  let unknown = false;
  const pkg = await fs.readFile(path.join(dir, "package.json"), "utf8").then((t) => JSON.parse(t) as { jest?: Record<string, unknown> }, () => undefined);
  const sources: Array<Record<string, unknown> | undefined> = [pkg?.jest];
  const jsonConfig = await fs.readFile(path.join(dir, "jest.config.json"), "utf8").then((t) => JSON.parse(t) as Record<string, unknown>, () => undefined);
  sources.push(jsonConfig);
  for (const src of sources) {
    const v = src?.testPathIgnorePatterns;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) configured = [...(configured ?? []), ...(v as string[])];
  }
  for (const name of ["jest.config.js", "jest.config.ts", "jest.config.mjs", "jest.config.cjs"]) {
    const text = await fs.readFile(path.join(dir, name), "utf8").catch(() => "");
    if (text.includes("testPathIgnorePatterns")) unknown = true;
  }
  if (unknown) {
    notes.push("The jest config sets testPathIgnorePatterns in code, so .agent/ and .agent-trash/ were not excluded; add them to that list.");
    return [];
  }
  return [...new Set([...(configured ?? ["/node_modules/"]), ...agent])].map((p) => `--testPathIgnorePatterns=${p}`);
}
