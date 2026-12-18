import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import type { SafePath } from "../security/sandbox.js";
import { isBinaryBuffer } from "../security/sandbox.js";
import { DEFAULT_IGNORED_DIRS, walk } from "../util/walk.js";
import { matchGlob } from "../util/glob.js";
import { log } from "../util/logger.js";
import { regexWorker } from "../util/regex-worker.js";
import { budgetText, truncationFooter, truncationMeta } from "../util/format.js";
import { READ_ONLY_ANNOTATIONS, ToolError, safeHandler, textResult, type ToolContext } from "./common.js";

const MAX_LINE_CHARS = 400;
const MAX_FILES_SCANNED = 50_000;

// ---------------------------------------------------------------------------
// ripgrep detection
// ---------------------------------------------------------------------------

let rgAvailable: Promise<string | null> | undefined;

/** Locate a real `rg` binary once per process (shell aliases/functions don't count). */
function detectRipgrep(): Promise<string | null> {
  if (process.env.MCP_DISABLE_RIPGREP === "true") return Promise.resolve(null);
  rgAvailable ??= new Promise((resolve) => {
    const bin = process.env.MCP_RIPGREP_PATH || "rg";
    try {
      const child = spawn(bin, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code === 0 ? bin : null));
    } catch {
      resolve(null);
    }
  });
  return rgAvailable;
}

// ---------------------------------------------------------------------------
// Result model
// ---------------------------------------------------------------------------

interface MatchLine {
  file: string; // display path relative to the search base
  line: number;
  text: string;
  isContext: boolean;
}

function clip(text: string): string {
  const t = text.replace(/\r?\n$/, "");
  return t.length > MAX_LINE_CHARS ? `${t.slice(0, MAX_LINE_CHARS)}…` : t;
}

function formatMatches(lines: MatchLine[]): string {
  const out: string[] = [];
  let prevFile = "";
  let prevLine = -1;
  for (const m of lines) {
    if (m.file !== prevFile) {
      if (out.length) out.push("");
      out.push(m.file);
      prevFile = m.file;
      prevLine = -1;
    } else if (prevLine !== -1 && m.line > prevLine + 1) {
      out.push("  --");
    }
    out.push(`  ${m.line}${m.isContext ? "-" : ":"} ${m.text}`);
    prevLine = m.line;
  }
  return out.join("\n");
}

interface SearchParams {
  base: SafePath;
  /** Only count matches per file; no lines are kept. */
  filesOnly: boolean;
  isFile: boolean;
  pattern: string;
  literal: boolean;
  caseSensitive: boolean;
  contextLines: number;
  maxResults: number;
  glob?: string;
  includeIgnored: boolean;
}

interface SearchOutcome {
  lines: MatchLine[];
  /** Matches whose lines are in `lines` (at most maxResults). */
  matchCount: number;
  /** Every match found, including those past maxResults. */
  totalMatches: number;
  /** Match count per file (display path relative to the search base), in discovery order. */
  perFile: Map<string, number>;
  /** Lines were dropped because maxResults was reached. */
  truncated: boolean;
  /** Counting stopped early (time or file limit), so the totals are lower bounds. */
  incomplete: boolean;
  engine: "ripgrep" | "node";
}

/** The node engine stops counting here so a pathological search cannot run unbounded. */
const MAX_COUNTED_MATCHES = 1_000_000;

// ---------------------------------------------------------------------------
// ripgrep engine
//
// Two passes: a `--json` pass that stops at maxResults (so huge result sets stay
// fast), then, only when it was cut short or for filesOnly, a `--count` pass with the
// same filters for the per-file totals. Both count matching LINES, like the Node engine.
// ---------------------------------------------------------------------------

interface RgPlan {
  /** Filter args shared by both passes, ending with `-- <target>`. */
  filters: string[];
  cwd: string;
  /** Root-relative directory of the paths rg prints. */
  prefix: string;
}

function planRipgrep(p: SearchParams, maxFileBytes: number): RgPlan {
  const args = ["--hidden", "--no-messages", `--max-filesize=${maxFileBytes}`];
  if (p.literal) args.push("--fixed-strings");
  args.push(p.caseSensitive ? "--case-sensitive" : "--ignore-case");
  if (p.glob) args.push("--glob", p.glob.includes("/") ? p.glob : `**/${p.glob}`);
  if (p.includeIgnored) {
    args.push("--no-ignore");
  } else {
    for (const dir of DEFAULT_IGNORED_DIRS) args.push("--glob", `!**/${dir}/**`);
  }
  args.push("--glob", "!**/.git/**");
  args.push("--regexp", p.pattern, "--", p.isFile ? path.basename(p.base.absolute) : ".");
  return {
    filters: args,
    cwd: p.isFile ? path.dirname(p.base.absolute) : p.base.absolute,
    prefix: p.isFile ? path.dirname(p.base.relative) : p.base.relative,
  };
}

const rootRelOf = (prefix: string, rel: string) => (prefix && prefix !== "." ? `${prefix}/${rel}` : rel);

/** Run rg, feeding stdout line by line; resolves with the exit code (null when killed). */
function streamRg(
  rg: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  onLine: (line: string, stop: () => void) => void,
): Promise<{ code: number | null; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(rg, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let buffer = "";
    let stderr = "";
    let stopped = false;
    let timedOut = false;
    let finished = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      child.kill("SIGTERM");
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stopped = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stopped) return;
      buffer += chunk;
      let nl: number;
      while (!stopped && (nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line) onLine(line, stop);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => {
      if (stderr.length < 4096) stderr += c;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!finished) {
        finished = true;
        reject(err);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      if (buffer && !stopped) onLine(buffer, stop);
      resolve({ code, stderr, timedOut });
    });
  });
}

async function runRipgrep(
  rg: string,
  p: SearchParams,
  isDenied: (rel: string) => boolean,
  maxFileBytes: number,
  timeoutMs: number,
): Promise<SearchOutcome> {
  const plan = planRipgrep(p, maxFileBytes);
  const deadline = Date.now() + timeoutMs;
  const badPattern = (stderr: string) => new ToolError(`ripgrep error: ${stderr.trim() || "invalid pattern"}`);

  const lines: MatchLine[] = [];
  const perFile = new Map<string, number>();
  let matchCount = 0;
  let truncated = false;
  let incomplete = false;

  if (!p.filesOnly) {
    const args = ["--json", ...(p.contextLines > 0 ? [`--context=${p.contextLines}`] : []), ...plan.filters];
    const r = await streamRg(rg, args, plan.cwd, timeoutMs, (raw, stop) => {
      // Cheap pre-filter: skip begin/end/summary records without parsing them.
      if (!raw.startsWith('{"type":"match"') && !raw.startsWith('{"type":"context"')) return;
      let msg: { type: string; data?: any };
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      const rel = String(msg.data?.path?.text ?? "").replace(/^\.\//, "");
      if (isDenied(rootRelOf(plan.prefix, rel))) return;
      if (msg.type === "match") {
        if (matchCount >= p.maxResults) {
          truncated = true;
          stop();
          return;
        }
        matchCount++;
        perFile.set(rel, (perFile.get(rel) ?? 0) + 1);
      }
      const text = msg.data?.lines?.text ?? msg.data?.lines?.bytes ?? "";
      const lineNo = Number(msg.data?.line_number ?? 0);
      lines.push({ file: rel, line: lineNo, text: clip(String(text)), isContext: msg.type === "context" });
    });
    // rg: 0 = matches, 1 = no matches, 2 = error (e.g. bad regex).
    if (r.code === 2 && !truncated && !r.timedOut && matchCount === 0) throw badPattern(r.stderr);
    if (r.timedOut) incomplete = true;
    if (!truncated) {
      return { lines, matchCount, totalMatches: matchCount, perFile, truncated, incomplete, engine: "ripgrep" };
    }
  }

  // Totals: a separate counting pass with the same filters (no lines are transferred).
  const counts = new Map<string, number>();
  let total = 0;
  const r = await streamRg(
    rg,
    ["--count", "--with-filename", "--null", ...plan.filters],
    plan.cwd,
    Math.max(1000, deadline - Date.now()),
    (raw) => {
      const nul = raw.indexOf("\0");
      if (nul === -1) return;
      const rel = raw.slice(0, nul).replace(/^\.\//, "");
      const n = Number(raw.slice(nul + 1));
      if (!Number.isFinite(n) || isDenied(rootRelOf(plan.prefix, rel))) return;
      counts.set(rel, n);
      total += n;
    },
  );
  if (r.code === 2 && !r.timedOut && total === 0 && p.filesOnly) throw badPattern(r.stderr);
  if (r.timedOut) incomplete = true;
  return {
    lines: truncated ? trimDangling(lines, p.contextLines) : lines,
    matchCount,
    totalMatches: Math.max(total, matchCount),
    perFile: counts.size || !perFile.size ? counts : perFile,
    truncated,
    incomplete,
    engine: "ripgrep",
  };
}

/**
 * ripgrep emits "before" context ahead of each match. When we stop early, the tail
 * may hold before-context of a match we dropped; keep only context that trails a
 * kept match in the same file within the context window.
 */
function trimDangling(lines: MatchLine[], contextLines: number): MatchLine[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.isContext) {
    const ctx = lines[end - 1]!;
    let lastMatch: MatchLine | undefined;
    for (let i = end - 2; i >= 0 && lines[i]!.file === ctx.file; i--) {
      if (!lines[i]!.isContext) {
        lastMatch = lines[i];
        break;
      }
    }
    if (lastMatch && ctx.line > lastMatch.line && ctx.line - lastMatch.line <= contextLines) break;
    end--;
  }
  return lines.slice(0, end);
}

// ---------------------------------------------------------------------------
// Pure Node fallback engine
// ---------------------------------------------------------------------------

async function runNodeSearch(
  p: SearchParams,
  isDenied: (rel: string) => boolean,
  maxFileBytes: number,
  timeoutMs: number,
): Promise<SearchOutcome> {
  let regex: RegExp;
  try {
    const source = p.literal ? p.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : p.pattern;
    regex = new RegExp(source, p.caseSensitive ? "" : "i");
  } catch (err) {
    throw new ToolError(`Invalid regular expression: ${(err as Error).message}`);
  }

  const deadline = Date.now() + timeoutMs;
  const matcher = p.literal ? undefined : regexWorker(regex, Math.max(1000, timeoutMs));
  const out: MatchLine[] = [];
  const perFile = new Map<string, number>();
  let matchCount = 0;
  let totalMatches = 0;
  let truncated = false;
  let incomplete = false;
  let scanned = 0;

  const searchFile = async (abs: string, rel: string): Promise<boolean> => {
    let buf: Buffer;
    try {
      const st = await fs.stat(abs);
      if (!st.isFile() || st.size > maxFileBytes) return true;
      buf = await fs.readFile(abs);
    } catch {
      return true;
    }
    if (isBinaryBuffer(buf)) return true;
    const lines = buf.toString("utf8").split(/\r?\n/);
    // A user regex runs in a worker with a deadline, so a backtracking pattern cannot freeze the server.
    const hits = matcher ? await matcher.test(lines) : lines.map((l) => regex.test(l));
    let lastEmitted = -1;
    for (let i = 0; i < lines.length; i++) {
      if (!hits[i]) continue;
      totalMatches++;
      perFile.set(rel, (perFile.get(rel) ?? 0) + 1);
      if (totalMatches >= MAX_COUNTED_MATCHES) {
        incomplete = true;
        return false;
      }
      if (matchCount >= p.maxResults) {
        truncated = true;
        continue; // keep counting
      }
      matchCount++;
      if (p.filesOnly) continue;
      const from = Math.max(0, i - p.contextLines, lastEmitted + 1);
      const to = Math.min(lines.length - 1, i + p.contextLines);
      for (let j = from; j <= to; j++) {
        // Context after the match might itself be a match; mark it correctly.
        const isMatch = j === i || (j > i && hits[j]!);
        if (j > i && isMatch) break; // handled on its own iteration
        out.push({ file: rel, line: j + 1, text: clip(lines[j]!), isContext: !isMatch });
        lastEmitted = j;
      }
    }
    return true;
  };

  try {
    if (p.isFile) {
      await searchFile(p.base.absolute, path.basename(p.base.absolute));
    } else {
      for await (const entry of walk(p.base.absolute, { includeIgnored: p.includeIgnored, includeDirs: false })) {
        if (entry.isSymlink) continue;
        if (++scanned > MAX_FILES_SCANNED || Date.now() > deadline) {
          incomplete = true;
          break;
        }
        if (p.glob && !matchGlob(entry.relative, p.glob)) continue;
        const rootRel = p.base.relative ? `${p.base.relative}/${entry.relative}` : entry.relative;
        if (isDenied(rootRel)) continue;
        if (!(await searchFile(entry.absolute, entry.relative))) break;
      }
    }
  } finally {
    matcher?.close();
  }
  return { lines: out, matchCount, totalMatches, perFile, truncated, incomplete, engine: "node" };
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerSearchTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;
  const isDenied = (rel: string) => sandbox.isDenied(rel);

  server.registerTool(
    "glob_files",
    {
      title: "Find files by glob",
      description:
        "Find files matching a glob pattern (e.g. `**/*.ts`, `src/**/*.{js,jsx}`, `*.md`). Patterns without '/' match file names at any depth. Ignores node_modules, .git, dist, etc. unless includeIgnored is true. Sensitive files (.env, keys, credentials) are never returned. Returns paths relative to the search directory.",
      inputSchema: {
        pattern: z.string().min(1).describe("Glob pattern."),
        path: z.string().optional().describe("Directory to search (defaults to the root). Absolute, `alias:rel`, or relative."),
        root: z.string().optional().describe("Project root alias."),
        limit: z.number().int().min(1).max(5000).default(200).describe("Maximum number of results (default 200)."),
        includeIgnored: z.boolean().default(false),
        includeDirs: z.boolean().default(false).describe("Also return matching directories."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("glob_files", async ({ pattern, path: p, root, limit, includeIgnored, includeDirs }) => {
      const base = await sandbox.resolveSafePath(p ?? (root ? `${sandbox.getRoot(root).alias}:` : ""), {
        mustExist: true,
        allowRoot: true,
        root,
        skipDenyCheck: true,
      });
      if (!(await fs.stat(base.absolute)).isDirectory()) throw new ToolError(`${base.display} is not a directory.`);

      const results: string[] = [];
      let truncated = false;
      let scanned = 0;
      const deadline = Date.now() + config.callTimeoutMs;
      for await (const entry of walk(base.absolute, { includeIgnored, includeDirs })) {
        if (++scanned > MAX_FILES_SCANNED * 4 || Date.now() > deadline) {
          truncated = true;
          break;
        }
        if (!matchGlob(entry.relative, pattern)) continue;
        if (!entry.isDirectory && sandbox.isDenied(base.relative ? `${base.relative}/${entry.relative}` : entry.relative)) continue;
        if (results.length >= limit) {
          truncated = true;
          break;
        }
        results.push(entry.isDirectory ? `${entry.relative}/` : entry.relative);
      }
      const header = `${results.length} match${results.length === 1 ? "" : "es"} for "${pattern}" in ${base.display}${truncated ? " (truncated; refine the pattern or raise limit)" : ""}`;
      return textResult(results.length ? `${header}\n${results.join("\n")}` : header);
    }),
  );

  server.registerTool(
    "grep_search",
    {
      title: "Search file contents",
      description:
        "Search file contents for a regex (or literal text) across a directory or single file. Uses ripgrep when installed, otherwise a built-in Node search. Results are grouped by file as `<line>: text` (context lines use `<line>-`). Respects .gitignore when ripgrep is used. The header always gives totalMatches (the number of matching LINES, not individual matches within a line) and matchingFiles, even past maxResults. With filesOnly, returns just the matching files and their matching-line counts. Sensitive files are never searched.",
      inputSchema: {
        pattern: z.string().min(1).describe("Regular expression (or literal text when literal=true)."),
        path: z.string().optional().describe("Directory or file to search (defaults to the root)."),
        root: z.string().optional().describe("Project root alias."),
        glob: z.string().optional().describe("Only search files matching this glob, e.g. `*.ts` or `src/**/*.py`."),
        literal: z.boolean().default(false).describe("Treat pattern as a literal string."),
        caseSensitive: z.boolean().default(false).describe("Case-sensitive matching (default false)."),
        contextLines: z.number().int().min(0).max(10).default(0).describe("Lines of context around each match."),
        maxResults: z.number().int().min(1).max(2000).default(100).describe("Maximum matches to return (default 100). With filesOnly, maximum files listed."),
        includeIgnored: z.boolean().default(false).describe("Also search node_modules, dist, etc."),
        filesOnly: z.boolean().default(false).describe("Return only matching file paths with per-file match counts."),
        maxBytes: z
          .number()
          .int()
          .min(1024)
          .max(Math.max(1024, config.maxOutputBytes))
          .optional()
          .describe(`Most bytes of output (default and max ${config.maxOutputBytes}).`),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("grep_search", async (args) => {
      const base = await sandbox.resolveSafePath(args.path ?? (args.root ? `${sandbox.getRoot(args.root).alias}:` : ""), {
        mustExist: true,
        allowRoot: true,
        root: args.root,
      });
      const isFile = (await fs.stat(base.absolute)).isFile();
      const params: SearchParams = {
        base,
        isFile,
        filesOnly: args.filesOnly,
        pattern: args.pattern,
        literal: args.literal,
        caseSensitive: args.caseSensitive,
        contextLines: args.filesOnly ? 0 : args.contextLines,
        // filesOnly lists files, not lines, so every match is only counted.
        maxResults: args.filesOnly ? 0 : args.maxResults,
        glob: args.glob,
        includeIgnored: args.includeIgnored,
      };

      const rg = await detectRipgrep();
      let outcome: SearchOutcome;
      if (rg) {
        try {
          outcome = await runRipgrep(rg, params, isDenied, config.maxFileBytes * 4, config.callTimeoutMs);
        } catch (err) {
          if (err instanceof ToolError) throw err;
          log.warn("ripgrep failed; falling back to Node search", { error: (err as Error).message });
          outcome = await runNodeSearch(params, isDenied, config.maxFileBytes * 4, config.callTimeoutMs);
        }
      } else {
        outcome = await runNodeSearch(params, isDenied, config.maxFileBytes * 4, config.callTimeoutMs);
      }
      return textResult(formatGrepResult(outcome, args, base.display, args.maxBytes ?? config.maxOutputBytes));
    }),
  );
}

/** Header with totals, then either the file list or the grouped match lines, within a byte budget. */
export function formatGrepResult(
  outcome: SearchOutcome,
  args: { filesOnly: boolean; maxResults: number },
  baseDisplay: string,
  maxBytes: number,
): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : word.endsWith("h") ? "es" : "s"}`;
  const files = [...outcome.perFile.entries()];
  const totals = {
    totalMatches: outcome.totalMatches,
    matchingFiles: files.length,
    ...(outcome.incomplete ? { countsIncomplete: true } : {}),
  };
  let header = `${plural(outcome.totalMatches, "match")} in ${plural(files.length, "file")} under ${baseDisplay} [${outcome.engine}]`;
  let body: string;
  if (args.filesOnly) {
    const listed = files.slice(0, args.maxResults);
    if (listed.length < files.length) header += ` (listing ${listed.length} of ${files.length} files; narrow with path/glob)`;
    body = listed.map(([file, count]) => `${file} (${count})`).join("\n");
  } else {
    if (outcome.truncated) {
      header += ` (showing first ${outcome.matchCount}; narrow the search with path/glob or use filesOnly)`;
    }
    body = formatMatches(outcome.lines);
  }
  if (outcome.incomplete) header += " (search stopped early; counts are lower bounds)";
  header += `\n${JSON.stringify(totals)}`;
  if (!body) return header;
  // File contents must stay exact, so ANSI codes are not stripped here.
  const b = budgetText(body, {
    maxBytes,
    stripAnsi: false,
    hint: "Output truncated at maxBytes; narrow the search with path/glob, lower contextLines, or use filesOnly.",
  });
  return `${header}\n\n${b.text}${truncationFooter(truncationMeta(b))}`;
}
