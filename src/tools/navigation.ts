import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assertTextFile, isBinaryBuffer, type SafePath } from "../security/sandbox.js";
import { budgetText } from "../util/format.js";
import { detectLanguage, outlineSource, SUPPORTED_EXTENSIONS, type Lang, type OutlineSymbol } from "../util/outline.js";
import { DEFAULT_IGNORED_DIRS, walk } from "../util/walk.js";
import { READ_ONLY_ANNOTATIONS, ToolError, safeHandler, textResult, type ToolContext } from "./common.js";

/** Files walked by repo_map before it stops. */
const MAX_WALK_FILES = 5000;
/** Bytes of each key file parsed by repo_map. */
const MAX_PARSE_BYTES = 256 * 1024;
/** Files considered for ranking (stat'd) by repo_map. */
const MAX_RANK_CANDIDATES = 3000;
const REPO_MAP_MAX_BYTES = 64 * 1024;
const REPO_MAP_DEADLINE_MS = 15_000;
const MAX_OUTLINE_SYMBOLS = 3000;

const REPO_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ...DEFAULT_IGNORED_DIRS,
  "vendor",
  ".agent",
  ".agent-trash",
  "Pods",
  "DerivedData",
  ".dart_tool",
  ".expo",
  "bower_components",
  "site-packages",
]);

const MANIFEST_RE =
  /^(?:package\.json|tsconfig[\w.-]*\.json|pyproject\.toml|setup\.py|setup\.cfg|requirements[\w.-]*\.txt|go\.mod|Cargo\.toml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|pom\.xml|Makefile|Dockerfile|docker-compose\.ya?ml|compose\.ya?ml|\.mcp\.json|AGENTS\.md|CLAUDE\.md|README(?:\.[\w-]+)?)$/i;

const ENTRY_PATTERNS: Array<[RegExp, string]> = [
  [/^(?:src\/)?index\.[cm]?[jt]sx?$/, "index module"],
  [/^(?:src\/|app\/)?main\.(?:[cm]?[jt]sx?|py|go|rs|kt|java)$/, "main"],
  [/^cmd\/[^/]+\/main\.go$/, "Go command"],
  [/^(?:[^/]+\/)?src\/(?:main|lib)\.rs$/, "Rust crate root"],
  [/(?:^|\/)__main__\.py$/, "Python __main__"],
  [/^(?:[^/]+\/)?(?:manage|app|wsgi|asgi)\.py$/, "Python app"],
  [/(?:^|\/)(?:\w*Application|MainActivity)\.(?:kt|java)$/, "JVM entry"],
];

const TEST_RE =
  /(?:^|\/)(?:__tests__|__mocks__|tests?|spec|testdata|e2e)\/|\.(?:test|spec|stories)\.[^./]+$|_test\.(?:go|py)$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)conftest\.py$/;
const LOW_VALUE_DIR_RE = /(?:^|\/)(?:examples?|samples?|scripts|docs?|fixtures?|mocks?|benchmarks?|migrations)\//;
const KEY_NAME_RE =
  /^(?:index|main|app|server|cli|lib|mod|api|router|routes|config|types|core|client|service|handler|__init__|application|schema|models?)$/i;

const SHORT_LANG: Record<Lang, string> = {
  typescript: "ts",
  javascript: "js",
  python: "py",
  go: "go",
  rust: "rs",
  java: "java",
  kotlin: "kt",
};

const SHORT_KIND: Record<OutlineSymbol["kind"], string> = {
  class: "class",
  interface: "iface",
  type: "type",
  enum: "enum",
  function: "fn",
  method: "method",
  property: "prop",
  const: "const",
  variable: "var",
  struct: "struct",
  trait: "trait",
  impl: "impl",
  object: "object",
  module: "mod",
  namespace: "ns",
  export: "re-export",
};

function countLines(text: string): number {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.endsWith("\n") ? n - 1 : n;
}

/** Serialise an outline with one symbol per line (much smaller than pretty JSON). */
function formatOutlineJson(header: Record<string, unknown>, symbols: OutlineSymbol[], withSignatures: boolean): string {
  const lines: string[] = [];
  const emit = (list: OutlineSymbol[], indent: string): void => {
    list.forEach((s, idx) => {
      const { children, ...rest } = s;
      if (!withSignatures) delete rest.signature;
      const comma = idx < list.length - 1 ? "," : "";
      const head = JSON.stringify(rest);
      if (children && children.length > 0) {
        lines.push(`${indent}${head.slice(0, -1)}, "children": [`);
        emit(children, `${indent}  `);
        lines.push(`${indent}]}${comma}`);
      } else {
        lines.push(`${indent}${head}${comma}`);
      }
    });
  };
  const headerJson = JSON.stringify(header);
  lines.push(`${headerJson.slice(0, -1)}, "symbols": [`);
  emit(symbols, "  ");
  lines.push("]}");
  return lines.join("\n");
}

function countSymbols(list: OutlineSymbol[]): number {
  let n = 0;
  for (const s of list) n += 1 + (s.children ? countSymbols(s.children) : 0);
  return n;
}

/** Keep at most `max` symbols (depth-first), dropping the rest. */
function capSymbols(list: OutlineSymbol[], max: number): OutlineSymbol[] {
  let budget = max;
  const take = (items: OutlineSymbol[]): OutlineSymbol[] => {
    const out: OutlineSymbol[] = [];
    for (const s of items) {
      if (budget <= 0) break;
      budget--;
      const copy: OutlineSymbol = { ...s };
      if (s.children) copy.children = take(s.children);
      out.push(copy);
    }
    return out;
  };
  return take(list);
}

async function readHead(absPath: string, maxBytes: number): Promise<{ buf: Buffer; size: number }> {
  const handle = await fs.open(absPath, "r");
  try {
    const { size } = await handle.stat();
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await handle.read(buf, 0, len, 0);
    return { buf: buf.subarray(0, bytesRead), size };
  } finally {
    await handle.close();
  }
}

function formatSymbolsCompact(symbols: OutlineSymbol[], max: number): string {
  const exported = symbols.filter((s) => s.exported);
  const pool = exported.length > 0 ? exported : symbols;
  const parts = pool.slice(0, max).map((s) => {
    const members = s.children?.length ? ` (+${s.children.length})` : "";
    return `${SHORT_KIND[s.kind]} ${s.name}:${s.range[0]}${members}`;
  });
  if (pool.length > max) parts.push(`…+${pool.length - max} more`);
  if (exported.length > 0 && symbols.length > exported.length) {
    parts.push(`(${symbols.length - exported.length} non-exported omitted)`);
  }
  return parts.join(", ");
}

interface PackageSummary {
  text: string[];
  entries: Array<{ path: string; why: string }>;
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (out.length >= 10 || depth > 4) return;
  if (typeof value === "string") out.push(value);
  else if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out, depth + 1);
  }
}

function summarizePackageJson(raw: string): PackageSummary | undefined {
  let pkg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    pkg = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const text: string[] = [];
  const entries: Array<{ path: string; why: string }> = [];
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  const keys = (v: unknown): string[] => (v && typeof v === "object" ? Object.keys(v) : []);

  const nameParts = [str(pkg.name), str(pkg.version) ? `v${str(pkg.version)}` : undefined, str(pkg.type)].filter(Boolean);
  if (nameParts.length) text.push(`name: ${nameParts.join(" ")}`);
  const scripts = keys(pkg.scripts);
  if (scripts.length) text.push(`scripts: ${scripts.slice(0, 25).join(", ")}${scripts.length > 25 ? ", …" : ""}`);
  const deps = keys(pkg.dependencies).length;
  const devDeps = keys(pkg.devDependencies).length;
  const peerDeps = keys(pkg.peerDependencies).length;
  text.push(`dependencies: ${deps}, devDependencies: ${devDeps}${peerDeps ? `, peerDependencies: ${peerDeps}` : ""}`);
  const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : keys(pkg.workspaces).length ? (pkg.workspaces as { packages?: unknown }).packages : undefined;
  if (Array.isArray(ws) && ws.length) text.push(`workspaces: ${ws.slice(0, 10).map(String).join(", ")}`);

  for (const field of ["main", "module", "types"] as const) {
    const v = str(pkg[field]);
    if (v) entries.push({ path: v, why: `package.json ${field}` });
  }
  if (typeof pkg.bin === "string") entries.push({ path: pkg.bin, why: "package.json bin" });
  else for (const [k, v] of Object.entries((pkg.bin as Record<string, unknown>) ?? {})) {
    if (typeof v === "string") entries.push({ path: v, why: `package.json bin (${k})` });
  }
  const exportsList: string[] = [];
  collectStrings(pkg.exports, exportsList);
  for (const e of exportsList) entries.push({ path: e, why: "package.json exports" });
  const scriptsObj = (pkg.scripts as Record<string, unknown>) ?? {};
  const start = str(scriptsObj.start);
  if (start) text.push(`scripts.start: ${start.length > 120 ? `${start.slice(0, 119)}…` : start}`);
  return { text, entries };
}

function normalizeRel(p: string): string {
  return path.posix.normalize(p.replace(/\\/g, "/")).replace(/^\.\//, "").replace(/^\/+/, "");
}

export function registerNavigationTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;
  const pathDesc =
    "Absolute path, `alias:relative/path`, or a path relative to the root (when only one root is configured or `root` is given).";
  const rootArg = z.string().optional().describe("Project root alias to resolve relative paths against.");

  // ---------------------------------------------------------------- file_outline
  server.registerTool(
    "file_outline",
    {
      title: "File outline",
      description:
        "List the classes, functions, methods, types and exports in a source file with 1-based line ranges and one-line signatures (no bodies). Use it before reading a large file, then read_file just the ranges you need. Supports TS/JS, Python, Go, Rust, Java and Kotlin.",
      inputSchema: {
        path: z.string().describe(`Source file to outline. ${pathDesc}`),
        root: rootArg,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("file_outline", async ({ path: p, root }) => {
      const target = await sandbox.resolveSafePath(p, { mustExist: true, root });
      const size = await assertTextFile(target.absolute, target.display);
      if (size > config.maxFileBytes) {
        throw new ToolError(
          `${target.display} is ${size} bytes, above the ${config.maxFileBytes}-byte limit; use search or read_file with a line range instead.`,
        );
      }
      const language = detectLanguage(target.absolute);
      if (!language) {
        throw new ToolError(
          `Cannot outline ${target.display}: unsupported file type (supported: ${SUPPORTED_EXTENSIONS.join(", ")}). Use read_file instead.`,
        );
      }
      const source = await fs.readFile(target.absolute, "utf8");
      const lineCount = countLines(source);
      let symbols = outlineSource(source, language);
      const total = countSymbols(symbols);
      const header: Record<string, unknown> = { path: target.display, language, lineCount };
      if (total > MAX_OUTLINE_SYMBOLS) {
        symbols = capSymbols(symbols, MAX_OUTLINE_SYMBOLS);
        Object.assign(header, { truncated: true, totalSymbols: total });
      }
      if (total === 0) header.note = "No symbols recognised; use read_file to inspect the file.";
      const maxBytes = Math.max(4096, config.maxOutputBytes);
      let text = formatOutlineJson(header, symbols, true);
      if (Buffer.byteLength(text) > maxBytes) {
        header.signaturesOmitted = true;
        text = formatOutlineJson(header, symbols, false);
      }
      while (Buffer.byteLength(text) > maxBytes && symbols.length > 1) {
        const keep = Math.max(1, Math.floor(countSymbols(symbols) * 0.7));
        symbols = capSymbols(symbols, keep);
        Object.assign(header, { truncated: true, totalSymbols: total });
        text = formatOutlineJson(header, symbols, false);
      }
      return textResult(text);
    }),
  );

  // ---------------------------------------------------------------- repo_map
  server.registerTool(
    "repo_map",
    {
      title: "Repository map",
      description:
        "Bounded architecture overview of a project root or sub-directory: directory tree with file counts, manifest/config files, package.json summary, entry points, and the top-level/exported symbols of the most important source files. Call it first in an unfamiliar repo, before listing or reading many files.",
      inputSchema: {
        root: rootArg,
        path: z.string().optional().describe(`Sub-directory to map (defaults to the root). ${pathDesc}`),
        maxFiles: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(40)
          .describe("Maximum key files whose symbols are listed (1-200, default 40)."),
        maxSymbolsPerFile: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(15)
          .describe("Maximum symbols listed per key file (1-100, default 15)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("repo_map", async ({ root, path: p, maxFiles, maxSymbolsPerFile }) => {
      const started = Date.now();
      const base: SafePath = await sandbox.resolveSafePath(p ?? (root ? `${sandbox.getRoot(root).alias}:` : ""), {
        mustExist: true,
        allowRoot: true,
        root,
      });
      const st = await fs.stat(base.absolute);
      if (!st.isDirectory()) throw new ToolError(`${base.display} is not a directory; use file_outline for a single file.`);

      // ---- walk
      const files: Array<{ rel: string; absolute: string; depth: number }> = [];
      const dirs = new Set<string>();
      let walkTruncated = false;
      let walked = 0;
      const maxEntries = MAX_WALK_FILES * 4;
      for await (const entry of walk(base.absolute, { ignoreDirs: REPO_IGNORED_DIRS, maxEntries })) {
        if (++walked >= maxEntries) walkTruncated = true;
        if (entry.isSymlink) continue; // never follow links out of the tree
        const rootRel = base.relative ? `${base.relative}/${entry.relative}` : entry.relative;
        if (sandbox.isDenied(rootRel, { isDirectory: entry.isDirectory })) continue;
        if (entry.isDirectory) {
          if (entry.depth <= 2) dirs.add(entry.relative);
          continue;
        }
        if (files.length >= MAX_WALK_FILES) {
          walkTruncated = true;
          break;
        }
        files.push({ rel: entry.relative, absolute: entry.absolute, depth: entry.depth });
      }
      const fileSet = new Set(files.map((f) => f.rel));

      const out: string[] = [];
      out.push(`# Repo map: ${base.display}`);
      out.push(`Files scanned: ${files.length}${walkTruncated ? ` (walk stopped at its cap; pass \`path\` to map a sub-directory)` : ""}`);

      // ---- tree (depth ≤ 2)
      const counts = new Map<string, number>();
      const topFiles: string[] = [];
      for (const f of files) {
        const segs = f.rel.split("/");
        if (segs.length === 1) topFiles.push(f.rel);
        if (segs.length >= 2) counts.set(segs[0]!, (counts.get(segs[0]!) ?? 0) + 1);
        if (segs.length >= 3) {
          const sub = `${segs[0]}/${segs[1]}`;
          counts.set(sub, (counts.get(sub) ?? 0) + 1);
        }
      }
      out.push("", "## Tree (depth 2; counts include subdirectories)");
      if (topFiles.length) {
        out.push(`./ ${topFiles.length} file(s): ${topFiles.slice(0, 25).join(", ")}${topFiles.length > 25 ? ", …" : ""}`);
      }
      const topDirs = [...dirs].filter((d) => !d.includes("/")).sort();
      for (const d of topDirs.slice(0, 40)) {
        out.push(`${d}/ (${counts.get(d) ?? 0})`);
        const subs = [...dirs].filter((s) => s.startsWith(`${d}/`)).sort();
        const shown = subs.slice(0, 20).map((s) => `${s.slice(d.length + 1)}/ (${counts.get(s) ?? 0})`);
        if (shown.length) out.push(`  ${shown.join(", ")}${subs.length > 20 ? `, … +${subs.length - 20} more` : ""}`);
      }
      if (topDirs.length > 40) out.push(`… +${topDirs.length - 40} more directories`);

      // ---- manifests
      const manifests = files
        .filter((f) => f.depth <= 3 && MANIFEST_RE.test(path.posix.basename(f.rel)))
        .sort((a, b) => a.depth - b.depth || a.rel.localeCompare(b.rel));
      if (manifests.length) {
        out.push("", "## Manifests & config");
        out.push(manifests.slice(0, 40).map((m) => m.rel).join(", ") + (manifests.length > 40 ? ", …" : ""));
      }

      // ---- package.json
      const entries: Array<{ path: string; why: string; present: boolean }> = [];
      const addEntry = (rel: string, why: string): void => {
        const norm = normalizeRel(rel);
        if (!norm || norm.startsWith("..") || entries.some((e) => e.path === norm)) return;
        entries.push({ path: norm, why, present: fileSet.has(norm) });
      };
      if (fileSet.has("package.json")) {
        try {
          const pkgPath = await sandbox.resolveSafePath(path.join(base.absolute, "package.json"), { mustExist: true });
          const { buf } = await readHead(pkgPath.absolute, 1024 * 1024);
          const summary = summarizePackageJson(buf.toString("utf8"));
          if (summary) {
            out.push("", "## package.json", ...summary.text);
            for (const e of summary.entries) addEntry(e.path, e.why);
          }
        } catch {
          // unreadable package.json: skip the summary
        }
      }

      // ---- entry points by convention
      for (const f of files) {
        for (const [re, why] of ENTRY_PATTERNS) {
          if (re.test(f.rel)) {
            addEntry(f.rel, why);
            break;
          }
        }
      }
      if (entries.length) {
        out.push("", "## Entry points");
        for (const e of entries.slice(0, 30)) out.push(`${e.path} (${e.why}${e.present ? "" : "; not in scan — build output?"})`);
      }

      // ---- key files
      const candidates = files.filter((f) => detectLanguage(f.rel) && !TEST_RE.test(f.rel) && !/\.min\.[cm]?js$/.test(f.rel));
      const entrySet = new Set(entries.filter((e) => e.present && detectLanguage(e.path)).map((e) => e.path));
      const scored: Array<{ rel: string; absolute: string; score: number }> = [];
      for (const f of candidates.slice(0, MAX_RANK_CANDIDATES)) {
        let size = 0;
        try {
          size = (await fs.stat(f.absolute)).size;
        } catch {
          continue;
        }
        if (size > config.maxFileBytes || size > 2 * 1024 * 1024) continue;
        const baseName = path.posix.basename(f.rel).replace(/\.[^.]+$/, "").replace(/\.d$/, "");
        let score = -(f.depth - 1) * 1.5;
        if (KEY_NAME_RE.test(baseName)) score += 3;
        if (/^(?:src|lib|app|cmd|internal|pkg|server|packages)\//.test(f.rel)) score += 2;
        score += Math.min(4, Math.log2(size / 1024 + 1) * 1.5);
        if (size < 300) score -= 2;
        if (/\.d\.[cm]?ts$/.test(f.rel)) score -= 3;
        if (LOW_VALUE_DIR_RE.test(f.rel)) score -= 3;
        if (entrySet.has(f.rel)) score += 1000;
        scored.push({ rel: f.rel, absolute: f.absolute, score });
      }
      scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
      const keyFiles = scored.slice(0, maxFiles);

      if (keyFiles.length) {
        out.push("", `## Key files (${keyFiles.length} of ${candidates.length} source files; symbols as kind name:line, +N = members)`);
        let deadlineHit = false;
        for (const kf of keyFiles) {
          if (Date.now() - started > REPO_MAP_DEADLINE_MS) {
            deadlineHit = true;
            break;
          }
          const lang = detectLanguage(kf.rel)!;
          try {
            // Re-validate through the sandbox (symlinks, deny list) before reading.
            const safe = await sandbox.resolveSafePath(kf.absolute, { mustExist: true });
            const { buf, size } = await readHead(safe.absolute, MAX_PARSE_BYTES);
            if (isBinaryBuffer(buf)) continue;
            const text = buf.toString("utf8");
            const partial = size > buf.length;
            const symbols = outlineSource(text, lang);
            const lines = countLines(text);
            out.push(`${kf.rel} (${SHORT_LANG[lang]}, ${partial ? `≥${lines}` : lines} lines${partial ? ", first 256 KiB parsed" : ""})`);
            out.push(symbols.length ? `  ${formatSymbolsCompact(symbols, maxSymbolsPerFile)}` : "  (no symbols recognised)");
          } catch {
            continue;
          }
        }
        if (deadlineHit) out.push("… stopped early (time budget); narrow `path` for more detail.");
      }

      out.push("", "Next: file_outline <file> for full outlines with line ranges; read_file for specific ranges.");
      const budget = budgetText(out.join("\n"), {
        maxBytes: Math.min(REPO_MAP_MAX_BYTES, Math.max(4096, config.maxOutputBytes)),
        hint: "Repo map truncated; pass `path` to map a sub-directory or lower maxFiles.",
      });
      return textResult(budget.truncated ? `${budget.text}\n… ${budget.hint}` : budget.text);
    }),
  );
}
