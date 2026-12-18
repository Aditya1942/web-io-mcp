import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { Sandbox } from "../src/security/sandbox.js";
import { detectTestRunner, rerunPattern } from "../src/tools/tests.js";
import { registerTestTools } from "../src/tools/tests.js";
import { stopAllJobs } from "../src/util/jobs.js";
import { MAX_FAILURES, MAX_MESSAGE_CHARS, MAX_STACK_LINES, parseTestOutput, splitNodeid } from "../src/util/test-parsers.js";
import { makeConfig } from "./helpers.js";

const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, "fixtures", "test-output", name), "utf8");

describe("test output parsers", () => {
  it("parses vitest JSON", () => {
    const r = parseTestOutput("vitest", "", "", 1, { json: fixture("vitest-json.json") });
    expect(r).toMatchObject({ runner: "vitest", status: "failed", passed: 3, failed: 2, skipped: 1, durationMs: 200 });
    expect(r.failures[0]).toMatchObject({
      name: "math > divides",
      file: "/proj/src/math.test.ts",
      line: 9,
      message: "AssertionError: expected 2 to be 3 // Object.is equality",
    });
    // ANSI in failure messages is stripped.
    expect(r.failures[1]).toMatchObject({ name: "strings > upper > handles empty", line: 14, message: "Error: boom" });
  });

  it("parses vitest JSON printed to stdout", () => {
    expect(parseTestOutput("vitest", fixture("vitest-json.json"), "", 1)).toMatchObject({ passed: 3, failed: 2 });
  });

  it("parses jest JSON, including a suite that failed to run", () => {
    const r = parseTestOutput("jest", "", "", 1, { json: fixture("jest-json.json") });
    expect(r).toMatchObject({ status: "failed", passed: 4, failed: 1, skipped: 2, durationMs: 450 });
    expect(r.failures).toHaveLength(2);
    expect(r.failures[0]).toMatchObject({ name: "cart > totals with discount", file: "/proj/src/cart.test.js", line: 12 });
    expect(r.failures[1]).toMatchObject({
      file: "/proj/src/broken.test.js",
      line: 1,
      message: "Cannot find module './missing' from 'src/broken.test.js'",
    });
  });

  it("calls a run whose only problem is a broken suite an error", () => {
    const json = JSON.parse(fixture("jest-json.json"));
    json.testResults = json.testResults.slice(1);
    const r = parseTestOutput("jest", "", "", 1, { json: JSON.stringify(json) });
    expect(r).toMatchObject({ status: "error", failed: 0, passed: 3 });
  });

  it("parses vitest text output", () => {
    const r = parseTestOutput("vitest", fixture("vitest-text.txt"), "", 1);
    expect(r).toMatchObject({ status: "failed", passed: 5, failed: 1, skipped: 1, durationMs: 412 });
    expect(r.failures.map((f) => f.name)).toEqual(["src/broken.test.ts", "math > divides"]);
    expect(r.failures[1]).toMatchObject({ file: "src/math.test.ts", line: 9, message: "AssertionError: expected 2 to be 3 // Object.is equality" });
    expect(r.failures[0]!.message).toMatch(/^Error: Failed to load url \.\/missing/);
  });

  it("parses jest text output", () => {
    const r = parseTestOutput("jest", "", fixture("jest-text.txt"), 1);
    expect(r).toMatchObject({ status: "failed", passed: 4, failed: 2, skipped: 2, durationMs: 1234 });
    expect(r.failures.map((f) => [f.name, f.file, f.line])).toEqual([
      ["cart > totals with discount", "src/cart.test.js", 12],
      ["cart > rejects negative quantity", "src/cart.test.js", 19],
      ["src/broken.test.js", "src/broken.test.js", 1],
    ]);
    expect(r.failures[1]!.message).toBe("expect(received).toThrow()");
    expect(r.failures[0]!.stack).toMatch(/^expect\(received\)/);
  });

  it("parses pytest output", () => {
    const r = parseTestOutput("pytest", fixture("pytest.txt"), "", 1);
    expect(r).toMatchObject({ status: "failed", passed: 5, failed: 2, skipped: 2, durationMs: 120 });
    expect(r.failures).toEqual([
      expect.objectContaining({ name: "tests/test_math.py::test_divide", file: "tests/test_math.py", line: 12, message: "assert 2.0 == 3" }),
      expect.objectContaining({
        name: "tests/test_str.py::TestStr::test_upper",
        file: "tests/test_str.py",
        line: 8,
        message: "ValueError: bad input: a",
      }),
    ]);
    expect(r.failures[0]!.stack).toContain("assert divide(4, 2) == 3");
  });

  it("parses pytest sections without a short summary, and the no-tests exit code", () => {
    const text = fixture("pytest.txt").replace(/^(SKIPPED|FAILED) .*\n/gm, "");
    const r = parseTestOutput("pytest", text, "", 1);
    expect(r.failures.map((f) => [f.name, f.file, f.line])).toEqual([
      ["test_divide", "tests/test_math.py", 12],
      ["TestStr.test_upper", "src/strings.py", 3],
    ]);
    expect(parseTestOutput("pytest", "collected 0 items\n\n=== no tests ran in 0.01s ===\n", "", 5).status).toBe("no_tests");
    expect(parseTestOutput("pytest", "=== 3 passed in 0.20s ===", "", 0)).toMatchObject({ status: "passed", passed: 3 });
  });

  it("parses go test -json, counting subtests as leaves", () => {
    const r = parseTestOutput("go", fixture("go-test.jsonl"), "", 1);
    expect(r).toMatchObject({ status: "failed", passed: 3, failed: 2, skipped: 1, durationMs: 12 });
    expect(r.failures).toEqual([
      expect.objectContaining({ name: "example.com/calc.TestDivide", file: "calc_test.go", line: 15, message: "Divide(4, 2) = 3; want 2" }),
      expect.objectContaining({ name: "example.com/calc.TestTable/zero", file: "calc_test.go", line: 31, message: "got 1, want 0" }),
    ]);
  });

  it("reports a go package that did not build", () => {
    const out = [
      { Action: "start", Package: "ex/bad" },
      { Action: "output", Package: "ex/bad", Output: "# ex/bad\n" },
      { Action: "output", Package: "ex/bad", Output: "./bad.go:4:2: undefined: nope\n" },
      { Action: "output", Package: "ex/bad", Output: "FAIL\tex/bad [build failed]\n" },
      { Action: "fail", Package: "ex/bad", Elapsed: 0 },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    const r = parseTestOutput("go", out, "", 1);
    expect(r).toMatchObject({ status: "error", failed: 0 });
    expect(r.failures[0]).toMatchObject({ name: "ex/bad", file: "./bad.go", line: 4, message: "undefined: nope" });
  });

  it("parses cargo test output, both panic formats", () => {
    const r = parseTestOutput("cargo", fixture("cargo.txt"), "", 101);
    expect(r).toMatchObject({ status: "failed", passed: 2, failed: 2, skipped: 1, durationMs: 10 });
    expect(r.failures.map((f) => [f.name, f.file, f.line])).toEqual([
      ["tests::divides", "src/lib.rs", 20],
      ["tests::panics", "src/lib.rs", 31],
    ]);
    expect(r.failures[0]!.message).toContain("assertion `left == right` failed");
    expect(r.failures[1]!.message).toBe("index out of bounds: the len is 3 but the index is 7");
  });

  it("reports a cargo compile error", () => {
    const out = "error[E0425]: cannot find value `x` in this scope\n --> src/lib.rs:3:5\n  |\n\nerror: could not compile `calc` (lib test) due to 1 previous error\n";
    const r = parseTestOutput("cargo", "", out, 101);
    expect(r.status).toBe("error");
    expect(r.failures[0]).toMatchObject({ file: "src/lib.rs", line: 3, message: "cannot find value `x` in this scope" });
  });

  it("parses gradle console output", () => {
    const r = parseTestOutput("gradle", fixture("gradle.txt"), "", 1);
    expect(r).toMatchObject({ status: "failed", passed: 3, failed: 2, skipped: 1 });
    expect(r.failures.map((f) => [f.name, f.file, f.line, f.message])).toEqual([
      ["com.example.CalculatorTest > dividesByZero()", "CalculatorTest.kt", 20, "java.lang.ArithmeticException: / by zero"],
      ["com.example.CalculatorTest > subtracts()", "CalculatorTest.kt", 15, "org.opentest4j.AssertionFailedError: expected: <2> but was: <3>"],
    ]);
  });

  it("prefers gradle JUnit XML when present", () => {
    const r = parseTestOutput("gradle", "BUILD SUCCESSFUL in 1s\n", "", 0, { junitXml: [fixture("junit-gradle.xml")] });
    expect(r).toMatchObject({ status: "failed", passed: 3, failed: 2, skipped: 1, durationMs: 42 });
    expect(r.failures[0]).toMatchObject({
      name: "com.example.CalculatorTest > subtracts()",
      file: "CalculatorTest.kt",
      line: 15,
      message: "org.opentest4j.AssertionFailedError: expected: <2> but was: <3>",
    });
  });

  it("calls a gradle build failure without tests an error", () => {
    const out = "> Task :app:compileTestKotlin FAILED\ne: file:///proj/app/src/test/kotlin/ATest.kt:3:7 Unresolved reference 'x'.\n\nFAILURE: Build failed with an exception.\n\n* What went wrong:\nExecution failed for task ':app:compileTestKotlin'.\n\n* Try:\n";
    const r = parseTestOutput("gradle", out, "", 1);
    expect(r.status).toBe("error");
    expect(r.failures[0]).toMatchObject({ line: 3, message: "Unresolved reference 'x'." });
  });

  it("caps failures, message and stack size", () => {
    const failures = Array.from({ length: 80 }, (_, i) => ({
      ancestorTitles: [],
      title: `t${i}`,
      status: "failed",
      failureMessages: [`${"x".repeat(2000)}\n${Array.from({ length: 100 }, (_, j) => `  at frame${j} (/p/a.test.ts:${j + 1}:1)`).join("\n")}`],
    }));
    const json = JSON.stringify({ testResults: [{ name: "/p/a.test.ts", status: "failed", assertionResults: failures }] });
    const r = parseTestOutput("vitest", "", "", 1, { json });
    expect(r.failed).toBe(80);
    expect(r.failures).toHaveLength(MAX_FAILURES);
    expect(r.failures[0]!.message.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(r.failures[0]!.stack!.split("\n").length).toBeLessThanOrEqual(MAX_STACK_LINES + 1);
    expect(r.failures[0]!.stack!.length).toBeLessThanOrEqual(2000);
  });

  it("strips ANSI codes from text output", () => {
    const r = parseTestOutput("cargo", "\u001b[32mtest a ... ok\u001b[0m\ntest result: \u001b[32mok\u001b[0m. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n", "", 0);
    expect(r).toMatchObject({ status: "passed", passed: 1 });
  });

  it("parses pytest node ids with spaces and :: inside parametrize brackets", () => {
    const text = fixture("pytest-params.txt");
    const r = parseTestOutput("pytest", text, "", 1);
    expect(r).toMatchObject({ status: "failed", failed: 2, passed: 1 });
    expect(r.failures.map((f) => [f.name, f.file, f.line, f.message])).toEqual([
      ["tests/test_p.py::test_sp[a b]", "tests/test_p.py", 4, "assert 'a b' == 'ab'"],
      ["tests/test_p.py::test_eq[x::y-z[w]]", "tests/test_p.py", 9, "AssertionError: nope"],
    ]);
    expect(splitNodeid("t.py::TestA::test_eq[x::y-z[w]]")).toEqual(["t.py", "TestA", "test_eq[x::y-z[w]]"]);
  });

  it("counts a go parent test that fails on its own", () => {
    const r = parseTestOutput("go", fixture("go-parent-fail.jsonl"), "", 1);
    expect(r).toMatchObject({ status: "failed", passed: 1, failed: 1 });
    expect(r.failures).toEqual([expect.objectContaining({ name: "ex/p.TestParent", file: "a_test.go", line: 12, message: "parent broke" })]);
  });

  it("builds exact, escaped -t patterns for re-running failures", () => {
    const failed = [{ name: "suite > param 2", message: "" }, { name: "a.b > c(d)", message: "" }];
    const jest = new RegExp(rerunPattern("jest", failed)!);
    expect(jest.test("suite param 2")).toBe(true);
    expect(jest.test("suite param 20")).toBe(false);
    expect(jest.test("a.b c(d)")).toBe(true);
    expect(jest.test("axb c(d)")).toBe(false);
    const vitest = new RegExp(rerunPattern("vitest", failed)!);
    expect(vitest.test("suite > param 2")).toBe(true);
    expect(vitest.test("src/x.test.ts suite param 2")).toBe(true);
    expect(vitest.test("suite > param 20")).toBe(false);
    expect(vitest.test("mysuite > param 2")).toBe(false);
    // File-level load errors are not test names.
    expect(rerunPattern("vitest", [{ name: "/abs/a.test.ts", file: "/abs/a.test.ts", message: "" }])).toBeUndefined();
  });

  it("calls unrecognized output an error, and an empty run no_tests", () => {
    expect(parseTestOutput("vitest", "Error: config broke\n", "", 1)).toMatchObject({ status: "error", failures: [] });
    expect(parseTestOutput("vitest", "No test files found, exiting with code 1\n", "", 1).status).toBe("no_tests");
  });
});

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

let root = "";
const closers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-tests-")));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await fs.rm(root, { recursive: true, force: true });
});
afterAll(stopAllJobs);

async function connect(overrides: Partial<Config> = {}) {
  const config = makeConfig([{ alias: "proj", path: root }], { enableShell: true, ...overrides });
  const server = new McpServer({ name: "t", version: "1.0.0" }, { capabilities: { tools: {} } });
  registerTestTools({ server, config, sandbox: new Sandbox(config) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "run-tests-test", version: "1.0.0" });
  await server.connect(b);
  await client.connect(a);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name: "run_tests", arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: r.isError ?? false };
  };
  return { call, json: async (args: Record<string, unknown> = {}) => JSON.parse((await call(args)).text), client };
}

const write = async (rel: string, content: string, mode?: number) => {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  if (mode) await fs.chmod(file, mode);
};

/**
 * A stand-in vitest: records its argv, optionally sleeps, then writes a JSON report
 * with one failing test in src/a.test.ts unless FAKE_PASS exists.
 */
const FAKE_VITEST = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync("argv.log", JSON.stringify(args) + "\\n");
const delay = fs.existsSync("SLOW") ? 1500 : 0;
setTimeout(() => {
  const pass = fs.existsSync("FAKE_PASS");
  if (fs.existsSync("LOADERR")) {
    const out = args.find((a) => a.startsWith("--outputFile="))?.slice("--outputFile=".length);
    fs.writeFileSync(out, JSON.stringify({ testResults: [{ name: path.join(process.cwd(), "src/a.test.ts"), status: "failed", message: "Error: Failed to load ./missing", assertionResults: [] }] }));
    process.exit(1);
  }
  const out = args.find((a) => a.startsWith("--outputFile="))?.slice("--outputFile=".length);
  const report = { numTotalTests: 2, testResults: [{
    name: path.join(process.cwd(), "src/a.test.ts"), status: pass ? "passed" : "failed", startTime: 1, endTime: 6,
    assertionResults: [
      { ancestorTitles: ["suite"], title: "works", status: "passed", failureMessages: [] },
      { ancestorTitles: ["suite"], title: "breaks (a|b)", status: pass ? "passed" : "failed",
        failureMessages: pass ? [] : ["Error: nope\\n    at " + path.join(process.cwd(), "src/a.test.ts") + ":7:9"] },
    ] }] };
  fs.writeFileSync(out, JSON.stringify(report));
  process.exit(pass ? 0 : 1);
}, delay);
`;

async function fakeVitestProject() {
  await write("package.json", JSON.stringify({ devDependencies: { vitest: "^2.0.0" } }));
  await write("node_modules/.bin/vitest", FAKE_VITEST, 0o755);
  await write("src/a.test.ts", "// test\n");
}
const argvLog = async () =>
  (await fs.readFile(path.join(root, "argv.log"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as string[]);

describe("runner detection", () => {
  it("finds the nearest runner and honors an explicit one", async () => {
    await write("package.json", JSON.stringify({ scripts: { test: "jest" } }));
    await write("svc/pyproject.toml", "[tool.pytest.ini_options]\naddopts = '-q'\n");
    await write("svc/pkg/x.py", "");
    await write("go/go.mod", "module x\n");
    await write("rs/Cargo.toml", "[package]\n");
    await write("android/gradlew", "#!/bin/sh\n");
    await write("android/feature/build.gradle.kts", "");
    await write("web/vitest.config.ts", "");
    await write("web/package.json", JSON.stringify({ devDependencies: { jest: "1" } }));

    expect(await detectTestRunner(root, root)).toMatchObject({ runner: "jest", dir: root });
    expect(await detectTestRunner(path.join(root, "svc/pkg"), root)).toMatchObject({
      runner: "pytest",
      dir: path.join(root, "svc"),
      available: ["jest", "pytest"],
    });
    expect(await detectTestRunner(path.join(root, "go"), root)).toMatchObject({ runner: "go" });
    expect(await detectTestRunner(path.join(root, "rs"), root)).toMatchObject({ runner: "cargo" });
    expect(await detectTestRunner(path.join(root, "android/feature"), root)).toMatchObject({ runner: "gradle", dir: path.join(root, "android/feature") });
    // vitest wins over jest in the same directory; runner picks the other.
    expect(await detectTestRunner(path.join(root, "web"), root)).toMatchObject({ runner: "vitest" });
    expect(await detectTestRunner(path.join(root, "web"), root, "jest")).toMatchObject({ runner: "jest", dir: path.join(root, "web") });
    expect(await detectTestRunner(path.join(root, "svc"), root, "cargo")).toBeUndefined();
  });

  it("does not detect pytest from an unrelated pyproject", async () => {
    await write("pyproject.toml", "[project]\nname = 'x'\n");
    expect(await detectTestRunner(root, root)).toBeUndefined();
  });
});

describe("run_tests tool", () => {
  it("is absent without command execution", async () => {
    const config = makeConfig([{ alias: "proj", path: root }]);
    const server = new McpServer({ name: "t", version: "1.0.0" }, { capabilities: { tools: {} } });
    registerTestTools({ server, config, sandbox: new Sandbox(config) });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "x", version: "1.0.0" });
    await server.connect(b);
    await client.connect(a).catch(() => {});
    const tools = await client.listTools().catch(() => ({ tools: [] }));
    expect(tools.tools.map((t) => t.name)).not.toContain("run_tests");
    await client.close();
    await server.close();
  });

  it("runs, narrows, filters without a shell, and re-runs failures", async () => {
    await fakeVitestProject();
    const { json } = await connect();

    const first = await json();
    expect(first).toMatchObject({ runner: "vitest", status: "failed", passed: 1, failed: 1, cwd: "proj:." });
    expect(first.failures).toEqual([{ name: "suite > breaks (a|b)", file: "proj:src/a.test.ts", line: 7, message: "Error: nope", stack: expect.any(String) }]);
    expect(first.command).toBe("vitest run --reporter=json '--outputFile=<tmp>' '--exclude=**/.agent-trash/**' '--exclude=**/.agent/**'");

    // A filter full of shell syntax arrives as one literal argument.
    await json({ path: "src/a.test.ts", filter: "x; touch pwned $(id)" });
    expect(await fs.access(path.join(root, "pwned")).then(() => true, () => false)).toBe(false);

    const rerun = await json({ failedOnly: true });
    const log = await argvLog();
    expect(log[1]!.slice(-3)).toEqual(["-t", "x; touch pwned $(id)", "src/a.test.ts"]);
    expect(log[2]!.slice(-3)).toEqual(["-t", "(?:^|\\s)(?:suite(?: > | )breaks \\(a\\|b\\))$", "src/a.test.ts"]);
    expect(log[0]).toContain("--exclude=**/.agent-trash/**");
    expect(rerun.status).toBe("failed");

    await write("FAKE_PASS", "");
    expect(await json({ failedOnly: true })).toMatchObject({ status: "passed", passed: 2, failed: 0, failures: [] });
    const all = await json({ failedOnly: true });
    expect(all.notes).toEqual(["The previous run had no failures; ran all tests."]);
  });

  it("maps a load error's file-path name into the sandbox", async () => {
    await fakeVitestProject();
    await write("LOADERR", "");
    const { json } = await connect();
    const r = await json();
    expect(r.status).toBe("error");
    expect(r.failures[0]).toMatchObject({ name: "proj:src/a.test.ts", file: "proj:src/a.test.ts" });
    expect(JSON.stringify(r)).not.toContain(root);
  });

  it("keeps agent scratch directories out of jest and pytest runs", async () => {
    await write("package.json", JSON.stringify({ devDependencies: { jest: "^29.0.0" } }));
    await write("node_modules/.bin/jest", FAKE_VITEST, 0o755);
    await write("src/a.test.ts", "// test\n");
    await write(".agent-trash/old.test.ts", "");
    const { json } = await connect();
    await json();
    expect((await argvLog())[0]).toEqual(expect.arrayContaining([
      "--testPathIgnorePatterns=/node_modules/",
      "--testPathIgnorePatterns=/\\.agent-trash/",
      "--testPathIgnorePatterns=/\\.agent/",
    ]));

    await write("py/pytest.ini", "[pytest]\n");
    await write("py/.agent/x.py", "");
    await write("py/.venv/bin/pytest", `#!/bin/sh\necho "$@" > argv.txt\necho '=== 1 passed in 0.01s ==='\n`, 0o755);
    const r = await json({ path: "py" });
    expect(r).toMatchObject({ runner: "pytest", status: "passed", passed: 1 });
    expect(await fs.readFile(path.join(root, "py/argv.txt"), "utf8")).toBe("-rfEs --color=no --ignore=.agent\n");
  });

  it("hands back a slow run as a job and finishes it later", async () => {
    await fakeVitestProject();
    await write("SLOW", "");
    const { json } = await connect();
    const slow = await json({ waitMs: 100 });
    expect(slow).toMatchObject({ status: "running", runner: "vitest", jobId: expect.stringMatching(/^job_/) });
    expect(slow.hint).toContain(slow.jobId);
    const done = await json({ jobId: slow.jobId });
    expect(done).toMatchObject({ status: "failed", failed: 1, jobId: slow.jobId });
    // Asking again returns the same parsed result.
    expect(await json({ jobId: slow.jobId })).toEqual(done);
  });

  it("parses Gradle JUnit XML written by the run", async () => {
    await write(
      "gradlew",
      `#!/bin/sh\necho "$@" > argv.txt\nmkdir -p app/build/test-results/test\ncat > app/build/test-results/test/TEST-x.xml <<'XML'\n${fixture("junit-gradle.xml")}XML\necho "BUILD FAILED"\nexit 1\n`,
      0o755,
    );
    await write("settings.gradle.kts", "");
    await write("app/build.gradle.kts", "");
    await write("app/src/test/kotlin/CalculatorTest.kt", "");
    const { json } = await connect();
    const r = await json({ path: "app/src/test/kotlin/CalculatorTest.kt" });
    expect(r).toMatchObject({ runner: "gradle", status: "failed", passed: 3, failed: 2, skipped: 1, cwd: "proj:." });
    expect(await fs.readFile(path.join(root, "argv.txt"), "utf8")).toBe(":app:test --console=plain --continue --tests *CalculatorTest\n");
    expect(r.failures[0]).toMatchObject({ file: "CalculatorTest.kt", line: 15 });
  });

  it("shows the output tail when nothing could be parsed", async () => {
    await write("go.mod", "module x\n");
    await write("gradlew", "#!/bin/sh\necho 'something odd happened'\nexit 3\n", 0o755);
    const { json } = await connect();
    const r = await json({ runner: "gradle" });
    expect(r).toMatchObject({ status: "error", failures: [], exitCode: 3 });
    expect(r.outputTail).toContain("something odd happened");
  });

  it("rejects paths outside the root, sensitive files and bad filters", async () => {
    await fakeVitestProject();
    await write(".env", "SECRET=1\n");
    const { call } = await connect();
    expect((await call({ path: "/etc" })).text).toMatch(/outside the allowed roots/);
    expect((await call({ path: "../" })).text).toMatch(/outside the allowed roots/);
    expect((await call({ path: ".env" })).text).toMatch(/sensitive-file pattern/);
    expect((await call({ filter: "--reporter=evil" })).isError).toBe(true);
    expect((await call({ filter: "a\u0000b" })).isError).toBe(true);
    expect((await call({ jobId: "job_nope" })).text).toMatch(/Unknown run_tests job/);
  });

  it("explains a missing runner and respects the allowlist", async () => {
    await write("README.md", "hi\n");
    const { call } = await connect();
    expect((await call()).text).toMatch(/No supported test runner project found/);
    await fakeVitestProject();
    expect((await call({ runner: "cargo" })).text).toMatch(/No cargo project found.*Available here: vitest/);
    const limited = await connect({ shellAllowedCommands: ["npm test"] });
    expect((await limited.call()).text).toMatch(/not in the command allowlist/);
    const allowed = await connect({ shellAllowedCommands: ["vitest run"] });
    expect(JSON.parse((await allowed.call()).text)).toMatchObject({ status: "failed" });
  });

  const hasPytest = (() => {
    try {
      execFileSync("python3", ["-c", "import pytest"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!hasPytest)("runs real pytest", async () => {
    await write("pytest.ini", "[pytest]\n");
    await write("test_x.py", "def test_ok():\n    assert True\n\ndef test_bad():\n    assert 1 == 2\n");
    const { json } = await connect();
    const r = await json({ timeoutMs: 60_000 });
    if (r.status === "error" && /not installed/.test(JSON.stringify(r))) return;
    expect(r).toMatchObject({ runner: "pytest", status: "failed", passed: 1, failed: 1 });
    expect(r.failures[0]).toMatchObject({ name: "test_x.py::test_bad", file: "proj:test_x.py", line: 5 });
  });
});
