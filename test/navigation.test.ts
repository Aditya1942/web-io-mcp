import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { Sandbox } from "../src/security/sandbox.js";
import { registerNavigationTools } from "../src/tools/navigation.js";
import { detectLanguage, outlineSource, type Lang, type OutlineSymbol } from "../src/util/outline.js";
import { makeConfig } from "./helpers.js";

const src = (...lines: string[]): string => `${lines.join("\n")}\n`;

function find(symbols: OutlineSymbol[], name: string): OutlineSymbol {
  const hit = symbols.find((s) => s.name === name);
  if (!hit) throw new Error(`symbol ${name} not found in ${JSON.stringify(symbols.map((s) => s.name))}`);
  return hit;
}

const names = (symbols: OutlineSymbol[] | undefined): string[] => (symbols ?? []).map((s) => s.name);

describe("detectLanguage", () => {
  it("maps extensions to languages", () => {
    expect(detectLanguage("a/b.tsx")).toBe("typescript");
    expect(detectLanguage("x.mjs")).toBe("javascript");
    expect(detectLanguage("x.cts")).toBe("typescript");
    expect(detectLanguage("x.py")).toBe("python");
    expect(detectLanguage("x.go")).toBe("go");
    expect(detectLanguage("x.rs")).toBe("rust");
    expect(detectLanguage("X.java")).toBe("java");
    expect(detectLanguage("build.gradle.kts")).toBe("kotlin");
    expect(detectLanguage("README.md")).toBeUndefined();
  });
});

describe("outlineSource: TypeScript / JavaScript", () => {
  const code = src(
    'import x from "y";', //                                    1
    'export { a, b as c } from "./x";', //                      2
    'export * from "./y";', //                                  3
    "const re = /[{]/g; // a { in a comment", //               4
    "const tpl = `open ${`nested ${'}'}`} {`;", //              5
    "/* block { comment", //                                    6
    "   still } { comment */", //                               7
    "export class Greeter extends Base {", //                   8
    '  private name = "}";', //                                 9
    "  constructor(name: string) {", //                         10
    "    super();", //                                          11
    "    this.name = `${name} {`;", //                          12
    "  }", //                                                   13
    "  async greet(): Promise<{ text: string }> {", //          14
    "    return { text: '{' + this.name };", //                 15
    "  }", //                                                   16
    "  handler = (e: Event) => {", //                           17
    "    console.log(e);", //                                   18
    "  };", //                                                  19
    "}", //                                                     20
    "", //                                                      21
    "export const add = (a: number, b: number): number => {", // 22
    "  return a + b;", //                                       23
    "};", //                                                    24
    "const LIMIT = 10;", //                                     25
    "function helper() {", //                                   26
    "  const inner = () => 1;", //                              27
    "  return inner();", //                                     28
    "}", //                                                     29
    "export { helper };", //                                    30
    "export interface Shape {", //                              31
    "  area(): number;", //                                     32
    "  name?: string;", //                                      33
    "}", //                                                     34
    "export type Union =", //                                   35
    '  | { kind: "a" }', //                                     36
    '  | { kind: "b" };', //                                    37
    "export enum Color { Red, Green }", //                      38
    "export default function main() {}", //                     39
  );
  const symbols = outlineSource(code, "typescript");

  it("finds classes with method ranges unaffected by braces in strings, comments, regexes and templates", () => {
    const cls = find(symbols, "Greeter");
    expect(cls).toMatchObject({ kind: "class", range: [8, 20], exported: true });
    expect(cls.signature).toBe("export class Greeter extends Base");
    expect(names(cls.children)).toEqual(["name", "constructor", "greet", "handler"]);
    expect(find(cls.children!, "name")).toMatchObject({ kind: "property", range: [9, 9] });
    expect(find(cls.children!, "constructor")).toMatchObject({ kind: "method", range: [10, 13] });
    const greet = find(cls.children!, "greet");
    expect(greet).toMatchObject({ kind: "method", range: [14, 16] });
    expect(greet.signature).toBe("async greet(): Promise<{ text: string }>");
    expect(find(cls.children!, "handler")).toMatchObject({ kind: "method", range: [17, 19] });
  });

  it("detects arrow-function consts, plain consts and export status", () => {
    expect(find(symbols, "add")).toMatchObject({ kind: "function", range: [22, 24], exported: true });
    expect(find(symbols, "add").signature).toBe("export const add = (a: number, b: number): number =>");
    expect(find(symbols, "LIMIT")).toMatchObject({ kind: "const", range: [25, 25], exported: false });
    expect(find(symbols, "re")).toMatchObject({ kind: "const", range: [4, 4] });
    expect(find(symbols, "tpl")).toMatchObject({ kind: "const", range: [5, 5] });
    // Exported later via `export { helper }`; its local arrow is not a top-level symbol.
    expect(find(symbols, "helper")).toMatchObject({ kind: "function", range: [26, 29], exported: true });
    expect(names(symbols)).not.toContain("inner");
    expect(find(symbols, "main")).toMatchObject({ kind: "function", exported: true, range: [39, 39] });
  });

  it("lists re-exports, interfaces, multi-line types and enums", () => {
    expect(symbols.filter((s) => s.kind === "export").map((s) => s.name)).toEqual(["a", "c", "*"]);
    const shape = find(symbols, "Shape");
    expect(shape).toMatchObject({ kind: "interface", range: [31, 34], exported: true });
    expect(shape.children?.map((c) => `${c.kind}:${c.name}`)).toEqual(["method:area", "property:name"]);
    expect(find(symbols, "Union")).toMatchObject({ kind: "type", range: [35, 37], exported: true });
    expect(find(symbols, "Color")).toMatchObject({ kind: "enum", range: [38, 38] });
    for (const s of symbols) expect(s.signature?.length ?? 0).toBeLessThanOrEqual(160);
  });

  it("handles decorators and CommonJS exports in JavaScript", () => {
    const js = src(
      "@Component({", //   1
      "  selector: 'x',", // 2
      "})", //              3
      "class Widget {", //  4
      "  @Input() label = '';", // 5
      "  render() { return `}`; }", // 6
      "}", //               7
      "module.exports = { Widget };", // 8
      "exports.make = function () {};", // 9
    );
    const out = outlineSource(js, "javascript");
    const widget = find(out, "Widget");
    expect(widget.range).toEqual([1, 7]);
    expect(names(widget.children)).toEqual(["label", "render"]);
    expect(find(widget.children!, "render").range).toEqual([6, 6]);
    expect(find(out, "module.exports").exported).toBe(true);
    expect(find(out, "make")).toMatchObject({ kind: "function", exported: true });
  });
});

describe("outlineSource: Kotlin", () => {
  const code = src(
    "package demo", //                                    1
    "", //                                                2
    "const val TIMEOUT = 30", //                          3
    "", //                                                4
    "data class User(", //                                5
    "    val id: String,", //                             6
    "    val name: String,", //                           7
    ")", //                                               8
    "", //                                                9
    "class Repo(private val db: Db) : Base(), Api {", //  10
    "    companion object {", //                          11
    "        fun create(): Repo = Repo(Db())", //         12
    "    }", //                                           13
    "    private val cache = mutableMapOf<String, User>()", // 14
    "    suspend fun load(id: String): User? {", //       15
    '        val s = "${id.trim { it == \'}\' }} }"', //  16
    "        return null", //                             17
    "    }", //                                           18
    "}", //                                               19
    "", //                                                20
    "object Registry {", //                               21
    "    fun register(name: String) {}", //              22
    "}", //                                               23
    "enum class Color { RED, GREEN }", //                 24
    "fun String.shout(): String = uppercase()", //        25
    "private fun helper() {", //                          26
    '    val raw = """', //                              27
    "        }", //                                       28
    '    """', //                                         29
    "}", //                                               30
  );
  const symbols = outlineSource(code, "kotlin");

  it("finds classes, objects, data classes, enums and functions", () => {
    expect(find(symbols, "TIMEOUT")).toMatchObject({ kind: "const", range: [3, 3], exported: true });
    expect(find(symbols, "User")).toMatchObject({ kind: "class", range: [5, 8], exported: true });
    const repo = find(symbols, "Repo");
    expect(repo).toMatchObject({ kind: "class", range: [10, 19] });
    expect(names(repo.children)).toEqual(["Companion", "cache", "load"]);
    expect(find(repo.children!, "Companion")).toMatchObject({ kind: "object", range: [11, 13] });
    expect(find(repo.children!, "Companion").children?.[0]).toMatchObject({ kind: "method", name: "create" });
    expect(find(repo.children!, "load")).toMatchObject({ kind: "method", range: [15, 18] });
    expect(find(symbols, "Registry")).toMatchObject({ kind: "object", range: [21, 23] });
    expect(find(symbols, "Color")).toMatchObject({ kind: "enum", range: [24, 24] });
    expect(find(symbols, "shout")).toMatchObject({ kind: "function", range: [25, 25], exported: true });
    expect(find(symbols, "helper")).toMatchObject({ kind: "function", range: [26, 30], exported: false });
  });
});

describe("outlineSource: Java", () => {
  const code = src(
    "package com.example;", //                                         1
    "", //                                                             2
    "@Service", //                                                     3
    "public class UserService extends Base implements Api {", //       4
    "    private final Map<String, List<Integer>> cache = new HashMap<>();", // 5
    '    public static final String NAME = "a{";', //                 6
    "", //                                                             7
    "    public UserService(Repo repo) {", //                          8
    "        super(repo);", //                                         9
    "    }", //                                                        10
    "", //                                                             11
    "    @Override", //                                                12
    "    public List<User> findAll(int limit) throws IOException {", // 13
    "        String s = \"}\"; char c = '{';", //                     14
    "        return List.of();", //                                    15
    "    }", //                                                        16
    "", //                                                             17
    "    private static class Inner {", //                             18
    "        void run() {}", //                                        19
    "    }", //                                                        20
    "}", //                                                            21
    "", //                                                             22
    "interface Repo {", //                                             23
    "    User get(String id);", //                                     24
    "}", //                                                            25
  );
  const symbols = outlineSource(code, "java");

  it("finds classes, constructors, methods, fields and nested types", () => {
    const svc = find(symbols, "UserService");
    expect(svc).toMatchObject({ kind: "class", range: [3, 21], exported: true });
    expect(names(svc.children)).toEqual(["cache", "NAME", "UserService", "findAll", "Inner"]);
    expect(find(svc.children!, "findAll")).toMatchObject({ kind: "method", range: [12, 16] });
    expect(find(svc.children!, "findAll").signature).toBe("public List<User> findAll(int limit) throws IOException");
    expect(find(svc.children!, "Inner").children?.[0]).toMatchObject({ name: "run", range: [19, 19] });
    const repo = find(symbols, "Repo");
    expect(repo).toMatchObject({ kind: "interface", range: [23, 25], exported: false });
    expect(repo.children?.[0]).toMatchObject({ kind: "method", name: "get" });
  });
});

describe("outlineSource: Python", () => {
  const code = src(
    '"""Module docstring with def fake():"""', //   1
    "import os", //                                  2
    "", //                                           3
    "MAX_SIZE = 10", //                              4
    "", //                                           5
    "@dataclass", //                                 6
    "@other(", //                                    7
    "    flag=True,", //                             8
    ")", //                                          9
    "class Point:", //                               10
    '    """A { docstring."""', //                   11
    "    x: int", //                                 12
    "", //                                           13
    "    @property", //                              14
    "    def norm(self) -> float:", //               15
    "        text = '''", //                         16
    "def not_a_def():", //                           17
    "'''", //                                        18
    "        def inner():", //                       19
    "            pass", //                           20
    "        return 1.0", //                         21
    "", //                                           22
    "    async def fetch(self,", //                  23
    "                    url: str) -> None:", //     24
    "        await go(url)", //                      25
    "", //                                           26
    "", //                                           27
    "def _helper(a, b):  # trailing comment", //    28
    "    return a + b", //                           29
    "class Empty: pass", //                          30
  );
  const symbols = outlineSource(code, "python");

  it("uses indentation for ranges, attaches decorators and nests methods", () => {
    expect(names(symbols)).toEqual(["MAX_SIZE", "Point", "_helper", "Empty"]);
    const point = find(symbols, "Point");
    expect(point).toMatchObject({ kind: "class", range: [6, 25], exported: true });
    expect(names(point.children)).toEqual(["x", "norm", "fetch"]);
    expect(find(point.children!, "norm")).toMatchObject({ kind: "method", range: [14, 21] });
    const fetch = find(point.children!, "fetch");
    expect(fetch).toMatchObject({ kind: "method", range: [23, 25] });
    expect(fetch.signature).toBe("async def fetch(self, url: str) -> None");
    expect(find(symbols, "_helper")).toMatchObject({ kind: "function", range: [28, 29], exported: false });
    expect(find(symbols, "_helper").signature).toBe("def _helper(a, b)");
    expect(find(symbols, "Empty")).toMatchObject({ range: [30, 30] });
  });
});

describe("outlineSource: Go", () => {
  const code = src(
    "package main", //                            1
    "", //                                        2
    "type Server struct {", //                    3
    '\tName string `json:"}"`', //                4
    "}", //                                       5
    "", //                                        6
    "type (", //                                  7
    "\tID int", //                                8
    "\tHandler interface {", //                   9
    "\t\tServe() error", //                       10
    "\t}", //                                     11
    ")", //                                       12
    "", //                                        13
    "const Version = \"1.0 {\"", //               14
    "", //                                        15
    "func (s *Server) Start(port int) error {", // 16
    "\tif port == 0 { return nil }", //           17
    "\treturn nil", //                            18
    "}", //                                       19
    "", //                                        20
    "func helper[T any](v T) T {", //             21
    "\treturn v", //                              22
    "}", //                                       23
  );
  const symbols = outlineSource(code, "go");

  it("finds structs, grouped types, receiver methods and functions", () => {
    expect(find(symbols, "Server")).toMatchObject({ kind: "struct", range: [3, 5], exported: true });
    expect(find(symbols, "ID")).toMatchObject({ kind: "type", range: [8, 8] });
    const handler = find(symbols, "Handler");
    expect(handler).toMatchObject({ kind: "interface", range: [9, 11] });
    expect(handler.children?.[0]).toMatchObject({ kind: "method", name: "Serve" });
    expect(find(symbols, "Version")).toMatchObject({ kind: "const", exported: true });
    const start = find(symbols, "Server.Start");
    expect(start).toMatchObject({ kind: "method", range: [16, 19], exported: true });
    expect(start.signature).toBe("func (s *Server) Start(port int) error");
    expect(find(symbols, "helper")).toMatchObject({ kind: "function", range: [21, 23], exported: false });
  });
});

describe("outlineSource: Rust", () => {
  const code = src(
    "use std::fmt;", //                                              1
    "", //                                                           2
    "#[derive(Debug, Clone)]", //                                    3
    "pub struct Point { x: i32, y: i32 }", //                        4
    "", //                                                           5
    "enum Shape { Circle, Square }", //                              6
    "", //                                                           7
    "pub trait Area {", //                                           8
    "    fn area(&self) -> f64;", //                                 9
    "}", //                                                          10
    "", //                                                           11
    "impl<T: Clone> fmt::Display for Wrapper<T> where T: Debug {", // 12
    "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {", // 13
    "        let s = r#\"}\"#; let c = '}';", //                     14
    "        write!(f, \"{}\", s)", //                               15
    "    }", //                                                      16
    "}", //                                                          17
    "", //                                                           18
    "impl Point {", //                                               19
    "    pub fn new(x: i32) -> Self { Point { x, y: 0 } }", //       20
    "    fn helper<'a>(&'a self) -> &'a str { \"{\" }", //            21
    "}", //                                                          22
    "", //                                                           23
    "pub mod inner {", //                                            24
    "    pub fn nested() {}", //                                     25
    "}", //                                                          26
    "pub const MAX: usize = 3;", //                                  27
  );
  const symbols = outlineSource(code, "rust");

  it("finds structs, traits, impl blocks with methods, modules and pub visibility", () => {
    expect(find(symbols, "Point")).toMatchObject({ kind: "struct", range: [3, 4], exported: true });
    expect(find(symbols, "Shape")).toMatchObject({ kind: "enum", exported: false });
    expect(find(symbols, "Area").children?.[0]).toMatchObject({ kind: "method", name: "area", range: [9, 9] });
    const display = find(symbols, "fmt::Display for Wrapper<T>");
    expect(display).toMatchObject({ kind: "impl", range: [12, 17] });
    expect(display.children?.[0]).toMatchObject({ kind: "method", name: "fmt", range: [13, 16] });
    const impl = symbols.find((s) => s.kind === "impl" && s.name === "Point")!;
    expect(impl.range).toEqual([19, 22]);
    expect(impl.children?.map((c) => [c.name, c.exported])).toEqual([
      ["new", true],
      ["helper", false],
    ]);
    const inner = find(symbols, "inner");
    expect(inner).toMatchObject({ kind: "module", range: [24, 26], exported: true });
    expect(inner.children?.[0]).toMatchObject({ kind: "function", name: "nested" });
    expect(find(symbols, "MAX")).toMatchObject({ kind: "const", exported: true });
  });
});

describe("outlineSource robustness", () => {
  it("never throws on odd input", () => {
    const weird = ["", "}}}}{{{", "class {", "`unterminated ${", "'''", "fn (", "/* never closed", "\u0000\u0001", "x".repeat(5000)];
    const langs: Lang[] = ["typescript", "javascript", "python", "go", "rust", "java", "kotlin"];
    for (const lang of langs) for (const w of weird) expect(Array.isArray(outlineSource(w, lang))).toBe(true);
  });

  it("recovers after unbalanced code", () => {
    const out = outlineSource(src("function broken() {", "  if (x {", "}", "export function ok() {}"), "typescript");
    expect(names(out)).toContain("broken");
  });
});

describe("outlineSource regressions", () => {
  const ranges = (symbols: OutlineSymbol[]) => symbols.map((s) => [s.name, s.range[0], s.range[1]]);

  it("does not swallow the next symbol after a string initializer without a semicolon", () => {
    for (const lit of ['"x"', "'x'", "`x`", "`a ${b} c`"]) {
      const out = outlineSource(src(`export const a = ${lit}`, "export function B() {}"), "typescript");
      expect(ranges(out)).toEqual([
        ["a", 1, 1],
        ["B", 2, 2],
      ]);
    }
    expect(ranges(outlineSource(src("package p", 'var a = "x"', "var r = `y`", "func B() {}"), "go"))).toEqual([
      ["a", 2, 2],
      ["r", 3, 3],
      ["B", 4, 4],
    ]);
    expect(ranges(outlineSource(src('val a = "x"', "val c = 'c'", "fun b() {}"), "kotlin"))).toEqual([
      ["a", 1, 1],
      ["c", 2, 2],
      ["b", 3, 3],
    ]);
  });

  it("never treats a JSX closing tag as a regex and tolerates JSX text", () => {
    const out = outlineSource(
      src(
        "export function L() {",
        "  return <ul>{items.map((i) => <li>x</li>)}</ul>;",
        "}",
        "export function P() {",
        "  return (",
        "    <div>",
        "      <p>Don't stop</p>",
        "      <p>a } b / c {value}</p>",
        '      <a href="/x">it\'s</a>',
        "    </div>",
        "  );",
        "}",
        "export function B() {}",
      ),
      "typescript",
    );
    expect(ranges(out)).toEqual([
      ["L", 1, 3],
      ["P", 4, 12],
      ["B", 13, 13],
    ]);
  });

  it("names Go generic receivers by their base type", () => {
    const out = outlineSource(src("package p", "func (p *Pair[K, V]) Swap() {}", "func (Pair[K, V]) Keys() {}"), "go");
    expect(names(out)).toEqual(["Pair.Swap", "Pair.Keys"]);
  });

  it("keeps multi-line template initializers and comment-separated values in range", () => {
    const out = outlineSource(
      src(
        "const X = styled.button`", //            1
        "  color: red;", //                       2
        "  ${(p) => p.x};", //                    3
        "`", //                                   4
        "const ANSI =", //                        5
        "  // eslint-disable-next-line", //       6
        "  /\\x1b\\[[0-9;]*m/g;", //              7
        "const F =", //                           8
        "  /* note */", //                        9
        "  1", //                                10
        "const DOC = `Format:", //               11
        "*** Begin", //                          12
        "*** End`;", //                          13
        "export function B() {}", //             14
      ),
      "typescript",
    );
    expect(ranges(out)).toEqual([
      ["X", 1, 4],
      ["ANSI", 5, 7],
      ["F", 8, 10],
      ["DOC", 11, 13],
      ["B", 14, 14],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Tool integration
// ---------------------------------------------------------------------------

let root = "";
let outside = "";
const closers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-nav-")));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-nav-out-")));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

const write = async (rel: string, content: string | Buffer, base = root): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(base, rel)), { recursive: true });
  await fs.writeFile(path.join(base, rel), content);
};

async function connect(overrides: Partial<Config> = {}) {
  const config = makeConfig([{ alias: "proj", path: root }], overrides);
  const server = new McpServer({ name: "t", version: "1" });
  registerNavigationTools({ server, config, sandbox: new Sandbox(config) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "nav-test", version: "1.0.0" });
  await server.connect(b);
  await client.connect(a);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    return { text: r.content[0]!.text, isError: r.isError ?? false };
  };
}

describe("file_outline tool", () => {
  it("outlines a project file without bodies", async () => {
    await write(
      "src/app.ts",
      src("export class App {", "  run(): void {", '    console.log("SECRET_BODY_TEXT");', "  }", "}", "export const x = 1;"),
    );
    const call = await connect();
    const r = await call("file_outline", { path: "src/app.ts" });
    expect(r.isError).toBe(false);
    const body = JSON.parse(r.text) as { path: string; language: string; lineCount: number; symbols: OutlineSymbol[] };
    expect(body.path).toBe("proj:src/app.ts");
    expect(body.language).toBe("typescript");
    expect(body.lineCount).toBe(6);
    expect(body.symbols[0]).toMatchObject({ kind: "class", name: "App", range: [1, 5], exported: true });
    expect(body.symbols[0]!.children?.[0]).toMatchObject({ name: "run", range: [2, 4] });
    expect(r.text).not.toContain("SECRET_BODY_TEXT");
  });

  it("rejects sensitive, escaping, binary, oversized and unsupported files", async () => {
    await write(".env", "TOKEN=abc\n");
    await write("secret.ts", "export const s = 1;\n", outside);
    await fs.symlink(path.join(outside, "secret.ts"), path.join(root, "link.ts"));
    await write("bin.ts", Buffer.from([0x65, 0x00, 0x01, 0x02]));
    await write("big.ts", `export const a = "${"x".repeat(2000)}";\n`);
    await write("notes.md", "# hi\n");
    const call = await connect({ maxFileBytes: 1000 });

    const env = await call("file_outline", { path: ".env" });
    expect(env.isError).toBe(true);
    expect(env.text).toMatch(/sensitive/i);
    for (const p of ["link.ts", "../x.ts", path.join(outside, "secret.ts")]) {
      const r = await call("file_outline", { path: p });
      expect(r.isError, p).toBe(true);
      expect(r.text, p).toMatch(/outside the allowed roots|Access denied/);
    }
    const bin = await call("file_outline", { path: "bin.ts" });
    expect(bin.isError).toBe(true);
    expect(bin.text).toMatch(/binary/);
    const big = await call("file_outline", { path: "big.ts" });
    expect(big.isError).toBe(true);
    expect(big.text).toMatch(/limit/);
    const md = await call("file_outline", { path: "notes.md" });
    expect(md.isError).toBe(true);
    expect(md.text).toMatch(/read_file/);
  });
});

describe("repo_map tool", () => {
  beforeEach(async () => {
    await write(
      "package.json",
      JSON.stringify({
        name: "demo-app",
        version: "1.2.3",
        main: "dist/index.js",
        bin: { demo: "./src/cli.ts" },
        scripts: { build: "tsc", start: "node dist/index.js", test: "vitest" },
        dependencies: { zod: "1" },
        devDependencies: { vitest: "1", typescript: "5" },
      }),
    );
    await write("tsconfig.json", "{}\n");
    await write("README.md", "# Demo\n");
    await write("AGENTS.md", "rules\n");
    await write("src/index.ts", src("export function main() {}", "export class Server {", "  start() {}", "}"));
    await write("src/cli.ts", src("export const run = () => {};"));
    for (let i = 0; i < 6; i++) await write(`src/lib/mod${i}.ts`, src(`export function fn${i}() {}`, `function hidden${i}() {}`));
    await write("src/index.test.ts", src("export function testOnly() {}"));
    await write("service/app.py", src("class Api:", "    def get(self):", "        pass", "def create_app():", "    pass"));
    await write("cmd/tool/main.go", src("package main", "func main() {}"));
    await write("node_modules/dep/index.js", "module.exports = 1;\n");
    await write(".agent/notes/scratch.ts", "export function agentScratch() {}\n");
    await write(".agent-trash/old.ts", "export function trashedThing() {}\n");
    await write(".env", "TOKEN=abc\n");
    await write("certs/server.pem", "-----BEGIN-----\n");
  });

  it("summarises manifests, entry points and key-file symbols", async () => {
    const call = await connect();
    const r = await call("repo_map");
    expect(r.isError).toBe(false);
    const t = r.text;
    expect(t).toContain("# Repo map: proj:.");
    expect(t).toMatch(/## Manifests & config\n.*package\.json/);
    expect(t).toContain("tsconfig.json");
    expect(t).toContain("AGENTS.md");
    expect(t).toContain("name: demo-app v1.2.3");
    expect(t).toContain("scripts: build, start, test");
    expect(t).toContain("dependencies: 1, devDependencies: 2");
    expect(t).toContain("src/index.ts (index module)");
    expect(t).toContain("src/cli.ts (package.json bin (demo))");
    expect(t).toContain("cmd/tool/main.go (Go command)");
    expect(t).toContain("service/app.py (Python app)");
    expect(t).toMatch(/dist\/index\.js \(package\.json main; not in scan/);
    expect(t).toMatch(/src\/index\.ts \(ts, 4 lines\)\n {2}fn main:1, class Server:2 \(\+1\)/);
    expect(t).toMatch(/src\/lib\/mod0\.ts .*\n {2}fn fn0:1, \(1 non-exported omitted\)/);
    expect(t).toMatch(/service\/app\.py .*\n {2}class Api:1 \(\+1\), fn create_app:4/);
    expect(t).toMatch(/src\/ \(\d+\)/);
    // Ignored, test and sensitive files never show up.
    expect(t).not.toContain("node_modules");
    expect(t).not.toContain(".agent");
    expect(t).not.toContain("agentScratch");
    expect(t).not.toContain("trashedThing");
    expect(t).not.toContain("testOnly");
    expect(t).not.toContain(".env");
    expect(t).not.toContain("server.pem");
  });

  it("respects maxFiles, maxSymbolsPerFile and sub-directory paths", async () => {
    const call = await connect();
    const r = await call("repo_map", { maxFiles: 2, maxSymbolsPerFile: 1 });
    expect(r.isError).toBe(false);
    const section = r.text.split("## Key files")[1]!.split("\n\nNext:")[0]!;
    const fileLines = section.split("\n").filter((l) => /^\S+ \((?:ts|js|py|go|rs|java|kt), /.test(l));
    expect(fileLines).toHaveLength(2);
    // Entry points come first.
    expect(fileLines.map((l) => l.split(" ")[0])).toEqual(expect.arrayContaining(["src/index.ts"]));
    expect(section).toContain("…+1 more");

    const sub = await call("repo_map", { path: "src/lib" });
    expect(sub.isError).toBe(false);
    expect(sub.text).toContain("# Repo map: proj:src/lib");
    expect(sub.text).toContain("mod3.ts");
    expect(sub.text).not.toContain("package.json");

    const escape = await call("repo_map", { path: "../" });
    expect(escape.isError).toBe(true);
    const file = await call("repo_map", { path: "src/index.ts" });
    expect(file.isError).toBe(true);
    expect(file.text).toMatch(/not a directory/);
  });
});
