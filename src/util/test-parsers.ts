/**
 * Turn test-runner output into a small structured report: counts plus the
 * failing tests with file, line and a short message. Pure functions only, so
 * they can be tested against recorded output.
 */
import { stripAnsi } from "./format.js";

export const TEST_RUNNERS = ["vitest", "jest", "pytest", "go", "cargo", "gradle"] as const;
export type TestRunner = (typeof TEST_RUNNERS)[number];

export interface TestFailure {
  name: string;
  file?: string;
  line?: number;
  message: string;
  stack?: string;
}

export interface TestReport {
  runner: TestRunner;
  status: "passed" | "failed" | "error" | "no_tests";
  passed: number;
  failed: number;
  skipped: number;
  durationMs?: number;
  failures: TestFailure[];
}

/** Machine-readable output gathered next to the console output. */
export interface ExtraOutput {
  /** Contents of the vitest/jest `--outputFile` JSON report. */
  json?: string;
  /** Contents of JUnit XML files (Gradle `build/test-results`). */
  junitXml?: string[];
}

export const MAX_FAILURES = 50;
export const MAX_MESSAGE_CHARS = 500;
export const MAX_STACK_CHARS = 2000;
export const MAX_STACK_LINES = 20;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export interface ParsedRun {
  passed: number;
  failed: number;
  skipped: number;
  durationMs?: number;
  failures: TestFailure[];
  /** True when the output contained anything recognizable as a test result. */
  recognized: boolean;
  /** The run itself broke (suite failed to load, compile error) beyond test failures. */
  runError?: boolean;
  /** The runner said explicitly that no tests were found. */
  noTests?: boolean;
}

const empty = (): ParsedRun => ({ passed: 0, failed: 0, skipped: 0, failures: [], recognized: false });

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function capFailure(f: TestFailure): TestFailure {
  const out: TestFailure = { name: clip(f.name, 300), message: clip(f.message.trim() || "(no message)", MAX_MESSAGE_CHARS) };
  if (f.file) out.file = f.file;
  if (f.line !== undefined && Number.isFinite(f.line)) out.line = f.line;
  if (f.stack) {
    const lines = f.stack.replace(/^(\s*\n)+/, "").replace(/\s+$/, "").split("\n");
    let stack = lines.slice(0, MAX_STACK_LINES).join("\n");
    if (lines.length > MAX_STACK_LINES) stack += `\n… ${lines.length - MAX_STACK_LINES} more lines`;
    stack = clip(stack, MAX_STACK_CHARS);
    if (stack.trim()) out.stack = stack;
  }
  return out;
}

/** First non-blank line, trimmed. */
function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ""
  );
}

/** Remove common leading indentation. */
function dedent(lines: string[]): string {
  const indents = lines.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)![0].length);
  const min = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(min)).join("\n");
}

function finish(runner: TestRunner, p: ParsedRun, exitCode: number | null): TestReport {
  let status: TestReport["status"];
  if (p.failed > 0) status = "failed";
  else if (p.runError) status = "error";
  else if (p.noTests || (p.recognized && p.passed + p.skipped === 0 && exitCode === 0)) status = "no_tests";
  else if (!p.recognized || exitCode !== 0) status = "error";
  else if (p.passed + p.skipped === 0) status = "no_tests";
  else status = "passed";
  const report: TestReport = {
    runner,
    status,
    passed: p.passed,
    failed: p.failed,
    skipped: p.skipped,
    failures: p.failures.slice(0, MAX_FAILURES).map(capFailure),
  };
  if (p.durationMs !== undefined) report.durationMs = Math.round(p.durationMs);
  return report;
}

function parseDuration(value: string, unit: string): number {
  const n = Number(value);
  switch (unit) {
    case "ms":
      return n;
    case "m":
    case "min":
      return n * 60_000;
    default:
      return n * 1000;
  }
}

// ---------------------------------------------------------------------------
// vitest / jest JSON (vitest's json reporter mirrors jest's --json format)
// ---------------------------------------------------------------------------

interface JestJson {
  numPassedTests?: number;
  numFailedTests?: number;
  numPendingTests?: number;
  numTodoTests?: number;
  numTotalTests?: number;
  numRuntimeErrorTestSuites?: number;
  startTime?: number;
  testResults?: Array<{
    name: string;
    status?: string;
    message?: string;
    startTime?: number;
    endTime?: number;
    assertionResults?: Array<{
      title: string;
      fullName?: string;
      ancestorTitles?: string[];
      status: string;
      duration?: number | null;
      failureMessages?: string[];
      location?: { line: number; column?: number } | null;
    }>;
  }>;
}

/** Line of `file` in a stack trace (`at x (file:12:3)`, `❯ file:12:3`). */
function lineInStack(stack: string, file: string): number | undefined {
  const base = file.split(/[\\/]/).pop()!;
  for (const m of stack.matchAll(/([^\s()'"]+?):(\d+):\d+/g)) {
    const candidate = m[1]!.replace(/^file:\/\//, "");
    if (candidate === file || candidate.endsWith(`/${base}`) || candidate === base) return Number(m[2]);
  }
  return undefined;
}

export function parseJestJson(text: string): ParsedRun | undefined {
  let data: JestJson;
  try {
    data = JSON.parse(text) as JestJson;
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.testResults)) return undefined;
  const p = empty();
  p.recognized = true;
  let start = Infinity;
  let end = 0;
  for (const file of data.testResults) {
    if (file.startTime) start = Math.min(start, file.startTime);
    if (file.endTime) end = Math.max(end, file.endTime);
    const assertions = file.assertionResults ?? [];
    for (const a of assertions) {
      if (a.status === "passed") p.passed++;
      else if (a.status === "failed") {
        p.failed++;
        const stack = stripAnsi((a.failureMessages ?? []).join("\n"));
        const name = [...(a.ancestorTitles ?? []), a.title].filter(Boolean).join(" > ") || a.fullName || a.title;
        p.failures.push({
          name,
          file: file.name,
          line: lineInStack(stack, file.name) ?? a.location?.line ?? undefined,
          message: firstLine(stack),
          stack,
        });
      } else p.skipped++; // pending, skipped, todo, disabled
    }
    // A file that failed to load has no assertions but a message.
    if (file.status === "failed" && !assertions.some((a) => a.status === "failed")) {
      const stack = dedent(stripAnsi(file.message ?? "").split("\n").filter((l) => !/^\s*●/.test(l)));
      p.runError = true;
      p.failures.push({ name: file.name, file: file.name, line: lineInStack(stack, file.name), message: firstLine(stack) || "Test file failed to run", stack });
    }
  }
  if (Number.isFinite(start) && end >= start) p.durationMs = end - start;
  if (data.numTotalTests === 0 && data.testResults.length === 0) p.noTests = true;
  return p;
}

// ---------------------------------------------------------------------------
// vitest default reporter text
// ---------------------------------------------------------------------------

const VITEST_SEPARATOR = /^\s*⎯{3,}/;

export function parseVitestText(text: string): ParsedRun {
  const p = empty();
  const lines = text.split("\n");
  for (const line of lines) {
    const tests = /^\s*Tests\s{2,}(.*)\((\d+)\)\s*$/.exec(line);
    if (tests) {
      p.recognized = true;
      for (const m of tests[1]!.matchAll(/(\d+) (failed|passed|skipped|todo)/g)) {
        const n = Number(m[1]);
        if (m[2] === "failed") p.failed += n;
        else if (m[2] === "passed") p.passed += n;
        else p.skipped += n;
      }
    }
    const duration = /^\s*Duration\s+([\d.]+)(ms|s|m)\b/.exec(line);
    if (duration) p.durationMs = parseDuration(duration[1]!, duration[2]!);
    if (/No test files found/i.test(line)) {
      p.recognized = true;
      p.noTests = true;
    }
    if (/^\s*Test Files\s{2,}.*\d+ failed/.test(line) && !/^\s*Tests\s/.test(line)) p.recognized = true;
  }

  // Detailed failures: " FAIL  file > suite > name" followed by the error and "❯ file:line:col".
  for (let i = 0; i < lines.length; i++) {
    const head = /^\s*FAIL\s+(\S+?)(?:\s+>\s+(.*?))?\s*(?:\[.*\])?\s*$/.exec(lines[i]!);
    if (!head) continue;
    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (VITEST_SEPARATOR.test(lines[j]!) || /^\s*FAIL\s+\S/.test(lines[j]!)) break;
      body.push(lines[j]!);
    }
    const file = head[1]!;
    const stack = body.join("\n");
    const loc = /❯\s+(\S+?):(\d+):\d+/.exec(stack);
    const name = head[2] ? head[2] : file;
    if (!head[2]) p.runError = true; // a whole file failed (import or syntax error)
    p.failures.push({
      name,
      file,
      line: loc && loc[1]!.endsWith(file.split("/").pop()!) ? Number(loc[2]) : lineInStack(stack, file),
      message: firstLine(stack),
      stack,
    });
    i = j - 1;
  }
  // Without detail sections, fall back to the "× name" lines of the run log.
  if (p.failures.length === 0) {
    let file: string | undefined;
    for (const line of lines) {
      const f = /^\s*[❯✓×]\s+(\S+\.\w+)\s+\(\d+ tests?/.exec(line);
      if (f) file = f[1];
      const x = /^\s+[×✗]\s+(.+?)(?:\s+\d+ms)?\s*$/.exec(line);
      if (x) p.failures.push({ name: x[1]!, file, message: "Test failed" });
    }
  }
  if (p.failures.length) p.recognized = true;
  return p;
}

// ---------------------------------------------------------------------------
// jest default reporter text
// ---------------------------------------------------------------------------

export function parseJestText(text: string): ParsedRun {
  const p = empty();
  const lines = text.split("\n");
  for (const line of lines) {
    const tests = /^Tests:\s+(.*)$/.exec(line);
    if (tests) {
      p.recognized = true;
      for (const m of tests[1]!.matchAll(/(\d+) (failed|passed|skipped|todo|pending)/g)) {
        const n = Number(m[1]);
        if (m[2] === "failed") p.failed += n;
        else if (m[2] === "passed") p.passed += n;
        else p.skipped += n;
      }
    }
    const time = /^Time:\s+([\d.]+)\s*(ms|s|m)\b/.exec(line);
    if (time) p.durationMs = parseDuration(time[1]!, time[2]!);
    if (/No tests found/.test(line)) {
      p.recognized = true;
      p.noTests = true;
    }
  }

  let file: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const fileHead = /^\s*(?:FAIL|PASS)\s+(\S+)/.exec(lines[i]!);
    if (fileHead) {
      file = fileHead[1];
      continue;
    }
    const head = /^\s*●\s+(.+?)\s*$/.exec(lines[i]!);
    if (!head || /^Console$/.test(head[1]!)) continue;
    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const l = lines[j]!;
      if (/^\s*●\s/.test(l) || /^\s*(FAIL|PASS)\s+\S/.test(l) || /^(Test Suites|Tests|Snapshots|Time):/.test(l)) break;
      body.push(l);
    }
    const stack = dedent(body);
    const suiteError = /Test suite failed to run/.test(head[1]!);
    if (suiteError) p.runError = true;
    p.failures.push({
      name: suiteError ? (file ?? head[1]!) : head[1]!.split(" › ").join(" > "),
      file,
      line: file ? lineInStack(stack, file) : undefined,
      message: firstLine(stack),
      stack,
    });
    i = j - 1;
  }
  if (p.failures.length) p.recognized = true;
  return p;
}

// ---------------------------------------------------------------------------
// pytest
// ---------------------------------------------------------------------------

export function parsePytest(text: string, exitCode: number | null): ParsedRun {
  const p = empty();
  const lines = text.split("\n");

  // Final summary: "== 2 failed, 5 passed, 1 skipped in 0.12s ==" (or without the rules in -q mode).
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.replace(/^=+\s*|\s*=+$/g, "").trim();
    const m = /^(.*?)\s+in\s+([\d.]+)s(?:\s+\(.*\))?$/.exec(line);
    if (!m) continue;
    const parts = [...m[1]!.matchAll(/(\d+) (failed|passed|skipped|errors?|xfailed|xpassed|deselected|warnings?)/g)];
    if (!parts.length && !/no tests ran/.test(m[1]!)) continue;
    p.recognized = true;
    p.durationMs = Number(m[2]) * 1000;
    for (const part of parts) {
      const n = Number(part[1]);
      switch (part[2]) {
        case "passed":
        case "xpassed":
          p.passed += n;
          break;
        case "failed":
        case "error":
        case "errors":
          p.failed += n;
          break;
        case "skipped":
        case "xfailed":
          p.skipped += n;
          break;
      }
    }
    if (/no tests ran/.test(m[1]!)) p.noTests = true;
    break;
  }
  if (exitCode === 5) {
    p.recognized = true;
    p.noTests = true;
  }

  // Failure and error sections: "____ test_name ____" up to the next header or rule.
  const sections = new Map<string, string[]>();
  let inSection = false;
  let current: string[] | undefined;
  for (const line of lines) {
    if (/^=+ (FAILURES|ERRORS) =+$/.test(line)) {
      inSection = true;
      current = undefined;
      continue;
    }
    if (/^=+ .* =+$/.test(line) || /^=+$/.test(line)) {
      inSection = false;
      current = undefined;
      continue;
    }
    if (!inSection) continue;
    const head = /^_{3,} (.+?) _{3,}$/.exec(line);
    if (head) {
      current = [];
      sections.set(head[1]!.replace(/^ERROR (?:at \w+ of|collecting) /, ""), current);
      continue;
    }
    current?.push(line);
  }

  /** Location line in a section: "tests/test_x.py:12: AssertionError". */
  const locate = (body: string[], file?: string) => {
    let found: { file: string; line: number } | undefined;
    for (const l of body) {
      const m = /^(\S+\.py):(\d+): /.exec(l);
      if (m && (!file || m[1] === file || file.endsWith(m[1]!) || m[1]!.endsWith(file))) found = { file: m[1]!, line: Number(m[2]) };
    }
    return found;
  };
  const sectionFor = (nodeid: string) => {
    const parts = splitNodeid(nodeid);
    const short = parts.slice(1).join(".");
    return sections.get(short) ?? sections.get(parts.at(-1)!) ?? sections.get(nodeid) ?? sections.get(parts[0]!);
  };

  const seen = new Set<string>();
  for (const line of lines) {
    const m = /^(FAILED|ERROR) (.+)$/.exec(line);
    const summary = m ? splitSummary(m[2]!) : undefined;
    if (!m || !summary || !summary.nodeid.includes(".py")) continue;
    const nodeid = summary.nodeid;
    if (seen.has(nodeid)) continue;
    seen.add(nodeid);
    const file = splitNodeid(nodeid)[0]!;
    const body = sectionFor(nodeid) ?? [];
    const eLine = body.find((l) => /^E\s/.test(l))?.replace(/^E\s+/, "");
    p.failures.push({
      name: nodeid,
      file,
      line: locate(body, file)?.line,
      message: summary.message ?? eLine ?? (m[1] === "ERROR" ? "Error" : "Failed"),
      stack: body.join("\n"),
    });
  }
  // No short summary (-r not set): use the sections themselves.
  if (p.failures.length === 0) {
    for (const [name, body] of sections) {
      const loc = locate(body);
      p.failures.push({
        name,
        file: loc?.file,
        line: loc?.line,
        message: body.find((l) => /^E\s/.test(l))?.replace(/^E\s+/, "") ?? "Failed",
        stack: body.join("\n"),
      });
    }
  }
  if (!p.recognized && p.failures.length) p.recognized = true;
  if (p.failed === 0 && p.failures.length) p.failed = p.failures.length;
  // Collection errors ("ERROR collecting") or usage errors break the run itself.
  if (exitCode !== null && exitCode >= 2 && exitCode !== 5) p.runError = true;
  return p;
}

/** Split a pytest node id on "::" outside parametrize brackets: `t.py::test_eq[x::y]`. */
export function splitNodeid(nodeid: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < nodeid.length; i++) {
    const c = nodeid[i];
    if (c === "[") depth++;
    else if (c === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && c === ":" && nodeid[i + 1] === ":") {
      parts.push(nodeid.slice(start, i));
      start = i + 2;
      i++;
    }
  }
  parts.push(nodeid.slice(start));
  return parts;
}

/** "tests/x.py::test[a - b] - AssertionError: x" → node id and message, splitting at the first " - " outside brackets. */
function splitSummary(rest: string): { nodeid: string; message?: string } {
  let depth = 0;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (c === "[") depth++;
    else if (c === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && rest.startsWith(" - ", i)) return { nodeid: rest.slice(0, i), message: rest.slice(i + 3) };
  }
  return { nodeid: rest.trimEnd() };
}

// ---------------------------------------------------------------------------
// go test -json
// ---------------------------------------------------------------------------

interface GoEvent {
  Action: string;
  Package?: string;
  Test?: string;
  Output?: string;
  Elapsed?: number;
}

export function parseGoJson(text: string): ParsedRun {
  const p = empty();
  const tests = new Map<string, { pkg: string; name: string; action?: string; output: string[] }>();
  const pkgOutput = new Map<string, string[]>();
  const pkgResult = new Map<string, string>();
  const stray: string[] = [];
  let elapsed = 0;

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let ev: GoEvent;
    try {
      ev = JSON.parse(line) as GoEvent;
      if (!ev || typeof ev.Action !== "string") throw new Error("not an event");
    } catch {
      stray.push(raw);
      continue;
    }
    p.recognized = true;
    const pkg = ev.Package ?? "";
    if (!ev.Test) {
      if (ev.Action === "output" || ev.Action === "build-output") {
        if (ev.Output) (pkgOutput.get(pkg) ?? pkgOutput.set(pkg, []).get(pkg)!).push(ev.Output);
      } else if (["pass", "fail", "skip"].includes(ev.Action)) {
        pkgResult.set(pkg, ev.Action);
        if (ev.Elapsed) elapsed = Math.max(elapsed, ev.Elapsed);
      }
      continue;
    }
    const key = `${pkg}\0${ev.Test}`;
    let t = tests.get(key);
    if (!t) tests.set(key, (t = { pkg, name: ev.Test, output: [] }));
    if (ev.Action === "output" && ev.Output) t.output.push(ev.Output);
    else if (["pass", "fail", "skip"].includes(ev.Action)) t.action = ev.Action;
  }

  const all = [...tests.values()];
  const isParent = (t: (typeof all)[number]) => all.some((o) => o.pkg === t.pkg && o.name.startsWith(`${t.name}/`));
  for (const t of all) {
    // Count leaves only: a parent usually fails because a subtest did. A parent that
    // failed with every subtest passing failed on its own, so it counts.
    if (isParent(t) && !(t.action === "fail" && !all.some((o) => o.pkg === t.pkg && o.name.startsWith(`${t.name}/`) && o.action === "fail"))) continue;
    if (t.action === "pass") p.passed++;
    else if (t.action === "skip") p.skipped++;
    else if (t.action === "fail") {
      p.failed++;
      const body = t.output.join("").replace(/\n$/, "").split("\n");
      const useful = body.filter((l) => !/^\s*(=== (RUN|PAUSE|CONT|NAME)|--- (FAIL|PASS|SKIP):)/.test(l));
      let file: string | undefined;
      let lineNo: number | undefined;
      let message = "";
      for (const l of useful) {
        const m = /^\s*([\w./-]+\.go):(\d+): ?(.*)$/.exec(l);
        if (m) {
          file = m[1];
          lineNo = Number(m[2]);
          message = m[3]!;
          break;
        }
      }
      if (!message) message = firstLine(useful.join("\n"));
      if (!file) {
        // A panic names the frame as "\t/abs/path/x_test.go:12 +0x1d".
        const frame = useful.map((l) => /^\s+(\S+_test\.go):(\d+)/.exec(l)).find(Boolean);
        if (frame) {
          file = frame[1];
          lineNo = Number(frame[2]);
        }
      }
      p.failures.push({ name: `${t.pkg ? `${t.pkg}.` : ""}${t.name}`, file, line: lineNo, message, stack: dedent(useful) });
    }
  }

  // A package that failed without a failing test did not build or crashed in init.
  for (const [pkg, result] of pkgResult) {
    if (result !== "fail" || all.some((t) => t.pkg === pkg && t.action === "fail")) continue;
    const out = (pkgOutput.get(pkg) ?? []).join("").split("\n").filter((l) => !/^(FAIL|ok)\s/.test(l) && l.trim() !== "FAIL");
    const loc = out.map((l) => /^\s*([\w./-]+\.go):(\d+)(?::\d+)?: (.*)$/.exec(l)).find(Boolean);
    p.runError = true;
    p.failures.push({
      name: pkg,
      file: loc?.[1],
      line: loc ? Number(loc[2]) : undefined,
      message: loc?.[3] ?? (firstLine(out.join("\n")) || firstLine(stray.join("\n")) || "Package failed"),
      stack: out.join("\n") || stray.join("\n"),
    });
  }
  if (!p.recognized && /\.go:\d+:\d+:/.test(stray.join("\n"))) {
    // Build errors printed before any JSON.
    p.recognized = true;
    p.runError = true;
    p.failures.push({ name: "build", message: firstLine(stray.filter((l) => /\.go:\d+/.test(l)).join("\n")), stack: stray.join("\n") });
  }
  if (all.length === 0 && [...pkgOutput.values()].flat().some((l) => /no test files/.test(l))) p.noTests = true;
  if (elapsed) p.durationMs = elapsed * 1000;
  return p;
}

// ---------------------------------------------------------------------------
// cargo test
// ---------------------------------------------------------------------------

export function parseCargo(text: string): ParsedRun {
  const p = empty();
  const lines = text.split("\n");
  const failedNames: string[] = [];
  let duration = 0;
  let sawResult = false;

  for (const line of lines) {
    const result = /^test result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) ignored;.*?(?:finished in ([\d.]+)s)?\s*$/.exec(line);
    if (result) {
      sawResult = true;
      p.recognized = true;
      p.passed += Number(result[2]);
      p.failed += Number(result[3]);
      p.skipped += Number(result[4]);
      if (result[5]) duration += Number(result[5]) * 1000;
      continue;
    }
    const t = /^test (.+?) \.\.\. (FAILED|ok|ignored)/.exec(line);
    if (t) {
      p.recognized = true;
      if (t[2] === "FAILED" && !failedNames.includes(t[1]!)) failedNames.push(t[1]!);
    }
  }
  if (sawResult) p.durationMs = duration;

  // "---- name stdout ----" sections hold the panic message.
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines) {
    const head = /^---- (.+?) stdout ----$/.exec(line);
    if (head) {
      sections.set(head[1]!, (current = []));
      continue;
    }
    if (current && (/^failures:\s*$/.test(line) || /^test result:/.test(line))) current = undefined;
    current?.push(line);
  }

  for (const name of failedNames.length ? failedNames : [...sections.keys()]) {
    const body = sections.get(name) ?? [];
    const text2 = body.join("\n");
    let file: string | undefined;
    let lineNo: number | undefined;
    let message = "";
    // Rust ≥1.73: "panicked at src/lib.rs:10:5:\nmessage"; older: "panicked at 'message', src/lib.rs:10:5".
    const modern = /panicked at ([^\s:'][^:]*):(\d+):\d+:\s*$/m.exec(text2);
    const legacy = /panicked at '([\s\S]*?)', ([^:]+):(\d+):\d+/.exec(text2);
    if (modern) {
      file = modern[1];
      lineNo = Number(modern[2]);
      const after = text2.slice(modern.index + modern[0].length).split("\n");
      message = after.filter((l) => l.trim() && !/^note: run with/.test(l)).slice(0, 4).join("\n");
    } else if (legacy) {
      message = legacy[1]!;
      file = legacy[2];
      lineNo = Number(legacy[3]);
    } else {
      message = firstLine(text2);
    }
    p.failures.push({ name, file, line: lineNo, message: message || "Test failed", stack: text2.trim() });
  }
  if (p.failed === 0 && p.failures.length) p.failed = p.failures.length;

  // Compile errors: "error[E0425]: ..." then " --> src/lib.rs:3:5".
  if (/^error(\[\w+\])?: /m.test(text) && (/could not compile/.test(text) || !sawResult)) {
    p.recognized = true;
    p.runError = true;
    for (let i = 0; i < lines.length && p.failures.length < MAX_FAILURES; i++) {
      const e = /^error(?:\[(\w+)\])?: (.*)$/.exec(lines[i]!);
      if (!e || /^could not compile|aborting due to/.test(e[2]!)) continue;
      const loc = /^\s*--> ([^:]+):(\d+):\d+/.exec(lines[i + 1] ?? "");
      p.failures.push({ name: `compile error${e[1] ? ` ${e[1]}` : ""}`, file: loc?.[1], line: loc ? Number(loc[2]) : undefined, message: e[2]! });
    }
  }
  if (sawResult && p.passed + p.failed + p.skipped === 0 && !p.runError) p.noTests = true;
  return p;
}

// ---------------------------------------------------------------------------
// Gradle console and JUnit XML
// ---------------------------------------------------------------------------

/** Pick the most useful "at ...(File.kt:12)" frame: the test class's own file, else the first non-framework one. */
function gradleFrame(stack: string[], className?: string): { file: string; line: number } | undefined {
  const frames = stack
    .map((l) => /^\s*at (?:\S+\/\/)?([\w$.<>]+)\(([^:()]+):(\d+)\)/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ fn: m[1]!, file: m[2]!, line: Number(m[3]) }));
  const simple = className?.split(".").pop()?.split("$")[0];
  const own = simple && frames.find((f) => f.file.replace(/\.\w+$/, "") === simple);
  const pick = own || frames.find((f) => !/^(java|javax|jdk|sun|kotlin|org\.junit|junit|org\.gradle|org\.opentest4j|org\.assertj)\./.test(f.fn));
  return pick ? { file: pick.file, line: pick.line } : undefined;
}

export function parseGradleConsole(text: string): ParsedRun {
  const p = empty();
  const lines = text.split("\n");
  for (const line of lines) {
    const sum = /^(\d+) tests? completed(?:, (\d+) failed)?(?:, (\d+) skipped)?/.exec(line.trim());
    if (sum) {
      p.recognized = true;
      const total = Number(sum[1]);
      const failed = Number(sum[2] ?? 0);
      const skipped = Number(sum[3] ?? 0);
      p.failed += failed;
      p.skipped += skipped;
      p.passed += total - failed - skipped;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const head = /^(\S+) > (.+) FAILED\s*$/.exec(lines[i]!);
    if (!head) continue;
    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length && /^\s+\S/.test(lines[j]!); j++) body.push(lines[j]!);
    const frame = gradleFrame(body, head[1]);
    p.failures.push({
      name: `${head[1]} > ${head[2]}`,
      file: frame?.file,
      line: frame?.line,
      message: firstLine(body.join("\n")) || "Test failed",
      stack: dedent(body),
    });
    i = j - 1;
  }
  if (p.failures.length) p.recognized = true;
  if (p.failed === 0 && p.failures.length) p.failed = p.failures.length;
  // A build that fails without any failing test is a compile or config problem.
  if (/^FAILURE: Build failed/m.test(text) && p.failures.length === 0) {
    p.recognized = true;
    p.runError = true;
    const what = /\* What went wrong:\n([\s\S]*?)(?:\n\* Try:|\n\n\*|$)/.exec(text);
    const compile = /^e: (?:file:\/\/)?(\S+?):(\d+):\d+ (.*)$/m.exec(text);
    p.failures.push({
      name: "build",
      file: compile?.[1],
      line: compile ? Number(compile[2]) : undefined,
      message: compile?.[3] ?? (what ? firstLine(what[1]!) : "Gradle build failed"),
      stack: what?.[1],
    });
  }
  return p;
}

function decodeXml(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

function attrs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]!] = decodeXml(m[2] ?? m[3] ?? "");
  return out;
}

export function parseJunitXml(docs: string[]): ParsedRun {
  const p = empty();
  let duration = 0;
  for (const doc of docs) {
    for (const suite of doc.matchAll(/<testsuite\b([^>]*)>/g)) {
      const a = attrs(suite[1]!);
      if (a.time) duration += Number(a.time) * 1000;
    }
    for (const m of doc.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      p.recognized = true;
      const a = attrs(m[1]!);
      const inner = m[2] ?? "";
      const problem = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(inner);
      if (problem) {
        p.failed++;
        const pa = attrs(problem[2]!);
        const stack = decodeXml(problem[3] ?? "").trim();
        const frame = gradleFrame(stack.split("\n"), a.classname);
        p.failures.push({
          name: a.classname ? `${a.classname} > ${a.name}` : (a.name ?? "test"),
          file: frame?.file,
          line: frame?.line,
          message: pa.message || firstLine(stack) || pa.type || "Test failed",
          stack,
        });
      } else if (/<skipped\b/.test(inner)) p.skipped++;
      else p.passed++;
    }
  }
  if (duration) p.durationMs = duration;
  return p;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function parseTestOutput(
  runner: TestRunner,
  stdout: string,
  stderr: string,
  exitCode: number | null,
  extra: ExtraOutput = {},
): TestReport {
  const out = stripAnsi(stdout).replace(/\r\n?/g, "\n");
  const err = stripAnsi(stderr).replace(/\r\n?/g, "\n");
  const both = `${out}\n${err}`;
  let p: ParsedRun;
  switch (runner) {
    case "vitest":
    case "jest": {
      const fromJson = (extra.json && parseJestJson(extra.json)) || (out.trimStart().startsWith("{") ? parseJestJson(out.trim()) : undefined);
      p = fromJson ?? (runner === "vitest" ? parseVitestText(both) : parseJestText(both));
      if (fromJson && /No (test files|tests) found/i.test(both) && fromJson.passed + fromJson.failed + fromJson.skipped === 0) {
        fromJson.noTests = true;
      }
      break;
    }
    case "pytest":
      p = parsePytest(both, exitCode);
      break;
    case "go":
      p = parseGoJson(both);
      break;
    case "cargo":
      p = parseCargo(both);
      break;
    case "gradle": {
      const consoleReport = parseGradleConsole(both);
      const xml = extra.junitXml?.length ? parseJunitXml(extra.junitXml) : undefined;
      if (xml?.recognized) {
        p = xml;
        // Keep a build failure the XML cannot know about.
        if (consoleReport.runError && xml.failed === 0) {
          p.runError = true;
          p.failures.push(...consoleReport.failures);
        }
      } else p = consoleReport;
      break;
    }
  }
  return finish(runner, p, exitCode);
}
