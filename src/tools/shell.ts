import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import readline from "node:readline";
import { z } from "zod";
import { budgetHeadTail, budgetText, stripAnsi, truncationMeta, type Budgeted } from "../util/format.js";
import { findJobLog, getJob, listJobs, startJob, type Job } from "../util/jobs.js";
import { regexWorker } from "../util/regex-worker.js";
import { READ_ONLY_ANNOTATIONS, ToolError, jsonResult, safeHandler, type ToolContext } from "./common.js";

/**
 * Allowlisted commands are spawned WITHOUT a shell, so nothing is ever interpreted.
 * These characters are still rejected (unquoted) so a model that tries to chain,
 * pipe or redirect gets a clear error instead of a confusing literal argument.
 */
const SHELL_META = /[;&|`$<>()\n\r]/;

/**
 * Split a command line into argv with simple POSIX-style quoting rules.
 * Quoted segments may contain metacharacters; unquoted ones may not.
 */
export function parseCommandLine(command: string): string[] {
  const argv: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (quote === '"' && (c === "$" || c === "`")) {
        throw new ToolError("Variable expansion and command substitution are not allowed in allowlisted commands.");
      } else current += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inToken = true;
    } else if (c === " " || c === "\t") {
      if (inToken) argv.push(current);
      current = "";
      inToken = false;
    } else if (SHELL_META.test(c)) {
      throw new ToolError(
        `Shell metacharacter "${c}" is not allowed when a command allowlist is configured. Run one command at a time without pipes, redirects, chaining or substitutions.`,
      );
    } else {
      current += c;
      inToken = true;
    }
  }
  if (quote) throw new ToolError("Unterminated quote in command.");
  if (inToken) argv.push(current);
  return argv;
}

/** True if argv begins with one of the allowlisted prefixes (e.g. `git` or `npm run`). */
export function isAllowedCommand(argv: string[], allowlist: string[]): boolean {
  if (argv.length === 0) return false;
  return allowlist.some((entry) => {
    const prefix = entry.trim().split(/\s+/);
    if (prefix.length > argv.length) return false;
    return prefix.every((tok, i) => argv[i] === tok);
  });
}

export function jobSummary(job: Job) {
  return {
    jobId: job.id,
    status: job.status,
    exitCode: job.exitCode,
    signal: job.signal,
    durationMs: job.durationMs,
    cwd: job.spec.cwdDisplay,
    logBytes: job.logBytes,
    ...(job.logExpired ? { logExpired: true } : {}),
  };
}

/**
 * Budget one finished stream: a small head (what ran) plus the tail (builds and tests
 * report failures last). `maxBytes` counts UTF-8 bytes after ANSI stripping.
 */
function headTailOf(job: Job, stream: "stdout" | "stderr", maxBytes: number): Budgeted {
  return budgetHeadTail(job.streamText(stream), {
    maxBytes,
    hint: `Showing the start and end of ${stream}. The full output is saved: call job_log_search with jobId "${job.id}" and headLines, tailLines or pattern.`,
  });
}

// ---------------------------------------------------------------------------
// job_log_search
// ---------------------------------------------------------------------------

export const MAX_LOG_PATTERN_CHARS = 500;
/** Literal patterns only see this much of each line. */
const MAX_MATCH_LINE_CHARS = 10_000;
/** Regexes only see this much of each line, which bounds the cost of a bad pattern. */
export const MAX_REGEX_LINE_CHARS = 2000;
const MAX_SHOWN_LINE_CHARS = 2000;
/** Lines handed to the regex worker per round trip. */
const REGEX_BATCH_LINES = 2000;

export interface LogSearchOptions {
  pattern?: string;
  regex?: boolean;
  ignoreCase?: boolean;
  contextLines?: number;
  headLines?: number;
  tailLines?: number;
  maxBytes: number;
  /** Stop reading at this time (epoch ms); counts are then lower bounds. */
  deadline?: number;
  /** Hard wall-clock limit for regex matching (default: until the deadline, else 30 s). */
  regexTimeoutMs?: number;
}

export interface LogSearchResult {
  logLines: number;
  logBytes: number;
  totalMatches?: number;
  /** Reading stopped at the deadline. */
  incomplete?: boolean;
  /** Tail lines are numbered from the end (-1 = last line) because the log could not be counted in time. */
  tailFromEnd?: boolean;
  output: Budgeted;
}

/** Compile a job_log_search pattern: literal by default, length-capped, errors made readable. */
export function compileLogPattern(pattern: string, regex: boolean, ignoreCase: boolean): RegExp {
  if (pattern.length > MAX_LOG_PATTERN_CHARS) {
    throw new ToolError(`pattern is longer than ${MAX_LOG_PATTERN_CHARS} characters.`);
  }
  const source = regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return new RegExp(source, ignoreCase ? "i" : "");
  } catch (err) {
    throw new ToolError(`Invalid regular expression: ${(err as Error).message}`);
  }
}

/** The last `n` lines of a file, read backwards from its end (at most `maxBytes` read). */
async function readLastLines(file: string, n: number, maxBytes: number): Promise<string[]> {
  const fh = await fs.open(file, "r");
  try {
    const size = (await fh.stat()).size;
    const chunks: Buffer[] = [];
    let pos = size;
    let newlines = 0;
    let read = 0;
    while (pos > 0 && newlines <= n && read < maxBytes) {
      const len = Math.min(64 * 1024, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, pos);
      chunks.unshift(buf);
      read += len;
      for (const b of buf) if (b === 10) newlines++;
    }
    const lines = Buffer.concat(chunks).toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    if (pos > 0) lines.shift(); // the first line may be cut
    return lines.slice(-n);
  } finally {
    await fh.close();
  }
}

/**
 * Stream a saved job log once: either grep it (matching lines with line numbers and
 * optional context, every match counted) or slice its head and/or tail. ANSI codes are
 * stripped before matching and display. Output lines are `<n>: text` for matches,
 * `<n>- text` for context and `<n>\ttext` for slices; `--` separates gaps. Regex
 * patterns run in a worker thread with a hard time limit.
 */
export async function searchLogFile(file: string, o: LogSearchOptions): Promise<LogSearchResult> {
  const st = await fs.stat(file);
  const re = o.pattern !== undefined ? compileLogPattern(o.pattern, o.regex ?? false, o.ignoreCase ?? false) : undefined;
  const regexMode = re !== undefined && (o.regex ?? false);
  const matchChars = regexMode ? MAX_REGEX_LINE_CHARS : MAX_MATCH_LINE_CHARS;
  const context = Math.max(0, Math.min(5, o.contextLines ?? 0));
  const clipLine = (t: string) => (t.length > MAX_SHOWN_LINE_CHARS ? `${t.slice(0, MAX_SHOWN_LINE_CHARS)}…` : t);

  const out: string[] = [];
  let outBytes = 0;
  let collecting = true;
  const emit = (line: string) => {
    if (!collecting) return;
    out.push(line);
    outBytes += Buffer.byteLength(line, "utf8") + 1;
    // Keep a little past the budget so budgetText reports the cut; then only count.
    if (outBytes > o.maxBytes * 1.25) collecting = false;
  };

  let lineNo = 0;
  let totalMatches = 0;
  let incomplete = false;
  let lastEmitted = 0;
  let afterLeft = 0;
  const before: Array<[number, string]> = [];
  const head: string[] = [];
  const headN = o.headLines ?? 0;
  const tailN = o.tailLines ?? 0;
  // Ring buffer of the last tailN lines: O(1) per line.
  const ring: Array<[number, string]> = new Array(tailN);

  const handleMatch = (n: number, line: string, matched: boolean) => {
    if (matched) {
      totalMatches++;
      if (collecting) {
        const firstNo = before.length ? before[0]![0] : n;
        if (lastEmitted && firstNo > lastEmitted + 1) emit("--");
        for (const [bn, t] of before) emit(`${bn}- ${clipLine(t)}`);
        emit(`${n}: ${clipLine(line)}`);
        lastEmitted = n;
        afterLeft = context;
      }
      before.length = 0;
      return;
    }
    if (afterLeft > 0 && collecting) {
      emit(`${n}- ${clipLine(line)}`);
      lastEmitted = n;
      afterLeft--;
      return;
    }
    if (context > 0) {
      before.push([n, line]);
      if (before.length > context) before.shift();
    }
  };

  const worker = regexMode
    ? regexWorker(re, o.regexTimeoutMs ?? (o.deadline !== undefined ? Math.max(1000, o.deadline - Date.now()) : 30_000))
    : undefined;
  let batch: Array<[number, string]> = [];
  const flush = async () => {
    if (!batch.length) return;
    const results = await worker!.test(batch.map(([, l]) => (l.length > matchChars ? l.slice(0, matchChars) : l)));
    for (let i = 0; i < batch.length; i++) handleMatch(batch[i]![0], batch[i]![1], results[i]!);
    batch = [];
  };

  const rl = readline.createInterface({
    input: createReadStream(file, { encoding: "utf8", highWaterMark: 1024 * 1024 }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  try {
    for await (const raw of rl) {
      lineNo++;
      if (o.deadline !== undefined && lineNo % 1000 === 0 && Date.now() > o.deadline) {
        lineNo--;
        incomplete = true;
        break;
      }
      const line = stripAnsi(raw);
      if (!re) {
        if (lineNo <= headN) head.push(`${lineNo}\t${clipLine(line)}`);
        if (tailN > 0) ring[lineNo % tailN] = [lineNo, line];
        continue;
      }
      if (worker) {
        batch.push([lineNo, line]);
        if (batch.length >= REGEX_BATCH_LINES) await flush();
        continue;
      }
      handleMatch(lineNo, line, re.test(line.length > matchChars ? line.slice(0, matchChars) : line));
    }
    if (worker) await flush();
  } finally {
    rl.close();
    worker?.close();
  }

  let tailFromEnd = false;
  if (!re) {
    out.push(...head);
    let tail: Array<[number, string]>;
    if (incomplete && tailN > 0) {
      // The forward read stopped early, so the ring holds a middle window, not the tail.
      // Read the real tail backwards; its absolute line numbers are unknown.
      tailFromEnd = true;
      const last = await readLastLines(file, tailN, Math.max(4 * o.maxBytes, 1024 * 1024));
      tail = last.map((l, i) => [i - last.length, stripAnsi(l)]);
    } else {
      tail = [];
      for (let n = Math.max(1, lineNo - tailN + 1); tailN > 0 && n <= lineNo; n++) tail.push(ring[n % tailN]!);
      tail = tail.filter(([n]) => n > headN);
    }
    if (head.length && tail.length && (tailFromEnd || tail[0]![0] > headN + 1)) out.push("--");
    out.push(...tail.map(([n, t]) => `${n}\t${clipLine(t)}`));
  }

  const output = budgetText(out.join("\n"), {
    maxBytes: o.maxBytes,
    stripAnsi: false,
    hint: re
      ? "Matches truncated at maxBytes; refine pattern, lower contextLines or raise maxBytes."
      : "Slice truncated at maxBytes; request fewer lines or raise maxBytes.",
  });
  return {
    logLines: lineNo,
    logBytes: st.size,
    ...(re ? { totalMatches } : {}),
    ...(incomplete ? { incomplete } : {}),
    ...(tailFromEnd ? { tailFromEnd } : {}),
    output,
  };
}

export function registerShellTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;
  if (!config.enableShell) return;
  const allowlist = config.shellAllowedCommands;
  const allowNote = allowlist.length
    ? ` Only commands starting with one of: ${allowlist.join(", ")}. Commands run without a shell: pipes, redirects, chaining and variable expansion are rejected; quote arguments with ' or ".`
    : " Runs via /bin/sh, so pipes and redirects work.";
  const waitArg = z.number().int().min(0).max(config.callTimeoutMs);
  const maxBytesArg = z
    .number()
    .int()
    .min(256)
    .max(Math.max(256, config.maxOutputBytes))
    .optional()
    .describe(`Most UTF-8 bytes of output per stream (default and max ${config.maxOutputBytes}).`);
  const requireJob = (id: string): Job => {
    const job = getJob(id);
    if (!job) throw new ToolError(`Unknown job "${id}". It may have expired or the server restarted; see list_jobs.`);
    return job;
  };

  server.registerTool(
    "run_command",
    {
      title: "Run shell command",
      description:
        `Run a command in a sandboxed working directory and return exitCode, stdout, stderr and timedOut. A command still running after waitMs keeps running as a job: the result has status "running" and a jobId to follow with job_output. Set waitMs to 0 for dev servers and other long-lived processes. stdin is closed, so interactive commands will fail.` +
        allowNote,
      inputSchema: {
        command: z.string().min(1).max(100_000).describe("Command line to execute."),
        cwd: z.string().optional().describe("Working directory (defaults to the root). Absolute, `alias:rel`, or relative."),
        root: z.string().optional().describe("Project root alias."),
        waitMs: waitArg
          .default(config.callTimeoutMs)
          .describe(`How long to wait for it to finish before returning a jobId (max and default ${config.callTimeoutMs}).`),
        timeoutMs: z
          .number()
          .int()
          .min(100)
          .max(config.shellMaxTimeoutMs)
          .optional()
          .describe(
            `Kill the command after this many ms (default ${config.shellTimeoutMs}, or ${config.shellMaxTimeoutMs} when waitMs is 0; max ${config.shellMaxTimeoutMs}).`,
          ),
        maxBytes: maxBytesArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    safeHandler("run_command", async ({ command, cwd, root, waitMs, timeoutMs, maxBytes }) => {
      const budget = maxBytes ?? config.maxOutputBytes;
      const dir = await sandbox.resolveSafePath(cwd ?? (root ? `${sandbox.getRoot(root).alias}:` : ""), {
        mustExist: true,
        allowRoot: true,
        root,
      });
      if (!(await fs.stat(dir.absolute)).isDirectory()) throw new ToolError(`${dir.display} is not a directory.`);

      let file = command;
      let args: string[] = [];
      if (allowlist.length) {
        const argv = parseCommandLine(command);
        if (!isAllowedCommand(argv, allowlist)) {
          throw new ToolError(`Command not allowed. Allowed prefixes: ${allowlist.join(", ")}.`);
        }
        file = argv[0]!;
        args = argv.slice(1);
      }

      const job = await startJob({
        file,
        args,
        shell: allowlist.length === 0,
        cwd: dir.absolute,
        cwdDisplay: dir.display,
        command,
        timeoutMs: timeoutMs ?? (waitMs === 0 ? config.shellMaxTimeoutMs : config.shellTimeoutMs),
        logTtlMs: config.jobLogTtlMs,
      }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new ToolError(`Command not found: ${command.split(/\s+/)[0]}`);
        throw err;
      });
      await job.wait(waitMs);

      if (job.running) {
        const { text, nextOffset } = job.readBytes(0, budget);
        return jsonResult({
          ...jobSummary(job),
          output: stripAnsi(text),
          nextOffset,
          next: `Still running. Call job_output with jobId "${job.id}" and offset ${nextOffset}, or stop_job.`,
        });
      }
      // A non-zero exit is a normal outcome reported in the payload, not a tool error.
      const stdout = headTailOf(job, "stdout", budget);
      const stderr = headTailOf(job, "stderr", budget);
      const cut = {
        ...(stdout.truncated ? { stdout: truncationMeta(stdout) } : {}),
        ...(stderr.truncated ? { stderr: truncationMeta(stderr) } : {}),
      };
      return jsonResult({
        ...jobSummary(job),
        timedOut: job.status === "timed_out",
        stdout: stdout.text,
        stderr: stderr.text,
        ...(Object.keys(cut).length ? { outputTruncation: cut } : {}),
      });
    }),
  );

  server.registerTool(
    "job_output",
    {
      title: "Read job output",
      description:
        "Wait for a job from run_command to finish (up to waitMs) and return its status plus combined stdout and stderr (ANSI codes stripped). Pass nextOffset from the previous result as offset to get only new output; omit offset for the latest output. To search or page the full saved output, use job_log_search.",
      inputSchema: {
        jobId: z.string().describe("Job id from run_command or list_jobs."),
        offset: z.number().int().min(0).optional().describe("Character offset to read from (nextOffset of the previous call)."),
        waitMs: waitArg
          .default(config.callTimeoutMs)
          .describe(`How long to wait for the job to finish (max and default ${config.callTimeoutMs}; 0 returns at once).`),
        maxBytes: maxBytesArg.describe(
          `Most UTF-8 bytes of output to return, counted before ANSI codes are stripped (default and max ${config.maxOutputBytes}). Offsets are in characters.`,
        ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("job_output", async ({ jobId, offset, waitMs, maxBytes }) => {
      const job = requireJob(jobId);
      await job.wait(waitMs);
      // Strip ANSI from the joined slice, so an escape split across chunks is still removed.
      const { text, ...position } = job.readBytes(offset, maxBytes ?? config.maxOutputBytes);
      return jsonResult({ ...jobSummary(job), ...position, output: stripAnsi(text) });
    }),
  );

  server.registerTool(
    "job_log_search",
    {
      title: "Search job log",
      description:
        `Search or page the full saved output (stdout and stderr interleaved) of a job from run_command, diagnostics or git_commit, running or finished. With pattern: matching lines as \`<n>: text\` with optional context (\`<n>- text\`), plus totalMatches. Without pattern: headLines and/or tailLines (default tailLines=100) as \`<n>\\ttext\`. Always returns logLines and logBytes. Regex patterns see the first ${MAX_REGEX_LINE_CHARS} characters of each line and fail if they run too long. Logs are deleted some time after the job ends.`,
      inputSchema: {
        jobId: z.string().min(1).max(100).describe("Job id from run_command or list_jobs."),
        pattern: z
          .string()
          .min(1)
          .max(MAX_LOG_PATTERN_CHARS)
          .optional()
          .describe("Text to find (literal unless regex is true)."),
        regex: z.boolean().default(false).describe("Treat pattern as a JavaScript regular expression."),
        ignoreCase: z.boolean().default(false).describe("Case-insensitive matching."),
        contextLines: z.number().int().min(0).max(5).default(0).describe("Lines of context around each match (max 5)."),
        headLines: z.number().int().min(1).max(100_000).optional().describe("Return the first N lines (no pattern)."),
        tailLines: z.number().int().min(1).max(100_000).optional().describe("Return the last N lines (no pattern)."),
        maxBytes: z
          .number()
          .int()
          .min(1024)
          .max(256 * 1024)
          .default(32 * 1024)
          .describe("Most bytes of output (default 32 KiB, max 256 KiB)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("job_log_search", async ({ jobId, pattern, regex, ignoreCase, contextLines, headLines, tailLines, maxBytes }) => {
      if (pattern !== undefined && (headLines !== undefined || tailLines !== undefined)) {
        throw new ToolError("Use either pattern or headLines/tailLines, not both.");
      }
      const found = findJobLog(jobId);
      if (!found) throw new ToolError(`No saved log for job "${jobId}". It may be unknown, or its log expired; see list_jobs.`);
      if (found.expired) {
        throw new ToolError(`The saved log of job "${jobId}" expired (logs are kept ${Math.round(config.jobLogTtlMs / 60000)} min after a job ends).`);
      }
      if (found.job?.logError && !(await fs.stat(found.path).catch(() => undefined))) {
        throw new ToolError(`The output log of job "${jobId}" could not be written (${found.job.logError}); use job_output.`);
      }
      const r = await searchLogFile(found.path, {
        pattern,
        regex,
        ignoreCase,
        contextLines,
        headLines,
        tailLines: pattern === undefined && headLines === undefined && tailLines === undefined ? 100 : tailLines,
        maxBytes,
        deadline: Date.now() + config.callTimeoutMs,
      }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new ToolError(`The saved log of job "${jobId}" expired or was removed.`);
        throw err;
      });
      return jsonResult({
        jobId,
        ...(found.job ? { status: found.job.status } : {}),
        logLines: r.logLines,
        logBytes: r.logBytes,
        ...(r.totalMatches !== undefined ? { totalMatches: r.totalMatches } : {}),
        ...(r.incomplete
          ? {
              incomplete: true,
              note: r.tailFromEnd
                ? "Stopped counting lines at the call time limit; logLines is a lower bound and tail lines are numbered from the end (-1 = last line)."
                : "Stopped reading at the call time limit; counts are lower bounds.",
            }
          : {}),
        output: r.output.text,
        ...truncationMeta(r.output),
      });
    }),
  );

  server.registerTool(
    "stop_job",
    {
      title: "Stop job",
      description: "Stop a running job and every process it started.",
      inputSchema: { jobId: z.string().describe("Job id from run_command or list_jobs.") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    safeHandler("stop_job", async ({ jobId }) => {
      const job = requireJob(jobId);
      job.kill("stopped");
      await job.wait(5000);
      return jsonResult(jobSummary(job));
    }),
  );

  server.registerTool(
    "list_jobs",
    {
      title: "List jobs",
      description:
        "List running and recently finished commands, newest first. Use it after a dropped connection to find a command whose result was lost, instead of running it again.",
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("list_jobs", async () =>
      jsonResult({ jobs: listJobs().map((job) => ({ ...jobSummary(job), command: job.spec.command.slice(0, 300) })) }),
    ),
  );
}
