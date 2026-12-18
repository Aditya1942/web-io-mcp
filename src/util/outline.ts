/**
 * Lightweight, dependency-free code outlines.
 *
 * Each language gets a small hand-written recogniser instead of a real parser:
 * strings, chars and comments are first blanked out (keeping offsets and line
 * breaks), so brace matching and the declaration regexes never trip over code
 * that only *looks* like syntax. Python uses indentation instead of braces.
 * The goal is a fast, robust "table of contents", not a full AST: unusual code
 * may yield fewer symbols, but the outliner never throws.
 */
import path from "node:path";

export type Lang = "typescript" | "javascript" | "python" | "go" | "rust" | "java" | "kotlin";

export type SymbolKind =
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "function"
  | "method"
  | "property"
  | "const"
  | "variable"
  | "struct"
  | "trait"
  | "impl"
  | "object"
  | "module"
  | "namespace"
  /** A re-export (`export { a } from "./x"`, `export * from "./y"`). */
  | "export";

export interface OutlineSymbol {
  kind: SymbolKind;
  name: string;
  /** 1-based inclusive [startLine, endLine]; decorators/annotations included. */
  range: [number, number];
  exported?: boolean;
  /** Declaration header on one line (no body), at most 160 characters. */
  signature?: string;
  children?: OutlineSymbol[];
}

const EXTENSIONS: Record<string, Lang> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".pyw": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
};

export const SUPPORTED_EXTENSIONS = Object.keys(EXTENSIONS);

/** Language for a file path by extension, or undefined when unsupported. */
export function detectLanguage(filePath: string): Lang | undefined {
  return EXTENSIONS[path.extname(filePath).toLowerCase()];
}

/** Outline a source file. Never throws; returns [] when nothing is recognised. */
export function outlineSource(source: string, language: Lang): OutlineSymbol[] {
  try {
    const src = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
    let symbols: OutlineSymbol[];
    switch (language) {
      case "typescript":
      case "javascript":
        symbols = outlineBraces(src, language, TS_TOP);
        break;
      case "java":
        symbols = outlineBraces(src, language, JAVA_TOP);
        break;
      case "kotlin":
        symbols = outlineBraces(src, language, KOTLIN_TOP);
        break;
      case "go":
        symbols = outlineBraces(src, language, GO_TOP);
        break;
      case "rust":
        symbols = outlineBraces(src, language, RUST_TOP);
        break;
      case "python":
        symbols = outlinePython(src);
        break;
      default:
        return [];
    }
    return prune(symbols);
  } catch {
    return [];
  }
}

function prune(list: OutlineSymbol[]): OutlineSymbol[] {
  for (const s of list) {
    if (s.children) {
      if (s.children.length === 0) delete s.children;
      else prune(s.children);
    }
  }
  return list;
}

// ---------------------------------------------------------------------------
// Masking: blank strings / chars / comments, keeping offsets and newlines
// ---------------------------------------------------------------------------

type StrKind = "sq" | "dq" | "tpl" | "kdq" | "kraw" | "jtext" | "py3s" | "py3d" | "goraw" | "rsdq" | "rsraw";

const REGEX_PREV_CHARS = new Set("(,=:[!&|?{};+-*%<>~^}".split(""));
const REGEX_PREV_WORDS = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "yield",
  "await",
  "instanceof",
]);

const JSX_PREV_CHARS = new Set("(,=:[!&|?{};}>".split(""));
const JSX_PREV_WORDS = new Set(["return", "yield", "default", "case", "await", "else", "do"]);

const isIdentChar = (ch: string | undefined): boolean => ch !== undefined && /[\w$]/.test(ch);

/**
 * Replace the contents of comments (and, unless `commentsOnly`, string/char
 * literals) with spaces. Output has the same length and line structure.
 */
export function maskSource(src: string, lang: Lang, commentsOnly = false): string {
  return maskDetailed(src, lang, commentsOnly).text;
}

interface JsxState {
  /** Elements whose children we are inside. */
  tagDepth: number;
  /** Inside a tag's `<...>` (name/attributes) rather than its children. */
  inTag: boolean;
  closing: boolean;
}

interface Masked {
  text: string;
  /** Offsets of newlines that sit inside string literals (not statement ends). */
  strNewlines: Set<number>;
}

/**
 * Like maskSource, but literal regions end with a `0` placeholder so a masked
 * value still reads as an operand (`const a = "x"` → `const a =    0`), and the
 * newlines inside multi-line literals are reported.
 */
function maskDetailed(src: string, lang: Lang, commentsOnly = false): Masked {
  const n = src.length;
  const parts: string[] = [];
  const strNewlines = new Set<number>();
  let seg = 0;
  const blank = (from: number, to: number, isComment: boolean): void => {
    if (to <= from || (commentsOnly && !isComment)) return;
    let body = src.slice(from, to).replace(/[^\n\r]/g, " ");
    if (!isComment) {
      for (let k = body.indexOf("\n"); k >= 0; k = body.indexOf("\n", k + 1)) strNewlines.add(from + k);
      const last = body.length - 1;
      // Python is indentation-based: a placeholder on a closing-quote line would look like code.
      if (lang !== "python" && body[last] === " ") body = `${body.slice(0, last)}0`;
    }
    parts.push(src.slice(seg, from), body);
    seg = to;
  };

  /** Scan JSX from `p` until the root element closes or a `{` expression starts. */
  function scanJsx(p: number, st: JsxState): { end: number; interp: boolean } {
    while (p < n) {
      const c = src[p]!;
      if (st.inTag) {
        if (c === '"' || c === "'") {
          const close = src.indexOf(c, p + 1);
          p = close < 0 ? n : close + 1;
          continue;
        }
        if (c === "{") return { end: p + 1, interp: true };
        if (c === "/" && src[p + 1] === ">") {
          st.inTag = false;
          p += 2;
          if (st.tagDepth === 0) return { end: p, interp: false };
          continue;
        }
        if (c === ">") {
          st.inTag = false;
          p++;
          if (st.closing) {
            st.closing = false;
            st.tagDepth--;
            if (st.tagDepth <= 0) return { end: p, interp: false };
          } else st.tagDepth++;
          continue;
        }
        p++;
        continue;
      }
      if (c === "{") return { end: p + 1, interp: true };
      if (c === "<") {
        if (src[p + 1] === "/") {
          st.inTag = true;
          st.closing = true;
          p += 2;
          continue;
        }
        if (/[A-Za-z>]/.test(src[p + 1] ?? "")) {
          st.inTag = true;
          st.closing = false;
          p++;
          continue;
        }
      }
      p++;
    }
    return { end: n, interp: false };
  }

  /** Does `<` at `at` look like the start of a JSX element (not a generic or comparison)? */
  function looksLikeJsx(at: number): boolean {
    const next = src[at + 1] ?? "";
    if (next === ">") return src.indexOf("</>", at) > 0;
    const m = /^<([A-Za-z][\w.:-]*)/.exec(src.slice(at, at + 200));
    if (!m) return false;
    const after = src.slice(at + m[0].length, at + m[0].length + 40);
    if (/^\s*(?:,|extends\b|>\s*\()/.test(after)) return false; // <T,>() / <T extends X> / <T>(x)
    const window = src.slice(at, at + 20000);
    if (window.includes(`</${m[1]}`)) return true;
    // Self-closing: the first `/>` comes before any `<` at the same level (approximation).
    const selfClose = window.indexOf("/>");
    const nextLt = window.indexOf("<", 1);
    return selfClose > 0 && (nextLt < 0 || selfClose < nextLt);
  }

  const isTs = lang === "typescript" || lang === "javascript";
  const nestedComments = lang === "kotlin" || lang === "rust";

  function scanString(p: number, kind: StrKind, hashes = 0): { end: number; interp: boolean } {
    while (p < n) {
      const ch = src[p]!;
      switch (kind) {
        case "sq":
        case "dq":
        case "kdq":
          if (ch === "\\") {
            p += 2;
            continue;
          }
          if (ch === "\n") return { end: p, interp: false };
          if (ch === (kind === "sq" ? "'" : '"')) return { end: p + 1, interp: false };
          if (kind === "kdq" && ch === "$" && src[p + 1] === "{") return { end: p + 2, interp: true };
          break;
        case "tpl":
          if (ch === "\\") {
            p += 2;
            continue;
          }
          if (ch === "`") return { end: p + 1, interp: false };
          if (ch === "$" && src[p + 1] === "{") return { end: p + 2, interp: true };
          break;
        case "kraw":
          if (src.startsWith('"""', p)) {
            let e = p + 3;
            while (src[e] === '"') e++;
            return { end: e, interp: false };
          }
          if (ch === "$" && src[p + 1] === "{") return { end: p + 2, interp: true };
          break;
        case "jtext":
        case "py3s":
        case "py3d": {
          if (ch === "\\") {
            p += 2;
            continue;
          }
          const close = kind === "py3s" ? "'''" : '"""';
          if (src.startsWith(close, p)) return { end: p + 3, interp: false };
          break;
        }
        case "goraw":
          if (ch === "`") return { end: p + 1, interp: false };
          break;
        case "rsdq":
          if (ch === "\\") {
            p += 2;
            continue;
          }
          if (ch === '"') return { end: p + 1, interp: false };
          break;
        case "rsraw":
          if (ch === '"') {
            let k = 0;
            while (k < hashes && src[p + 1 + k] === "#") k++;
            if (k === hashes) return { end: p + 1 + hashes, interp: false };
          }
          break;
      }
      p++;
    }
    return { end: n, interp: false };
  }

  const interp: Array<{ kind: StrKind | "jsx"; depth: number; jsx?: JsxState }> = [];
  let prevSig = -1; // index of last significant code char; -2 = an operand (string/regex)
  let i = 0;

  const startString = (at: number, openLen: number, kind: StrKind, hashes = 0): void => {
    const r = scanString(at + openLen, kind, hashes);
    blank(at, r.end, false);
    if (r.interp) interp.push({ kind, depth: 0 });
    prevSig = -2;
    i = r.end;
  };

  while (i < n) {
    const ch = src[i]!;
    if (ch === "\n" || ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }

    // Resume a template/interpolated string after `${ ... }`.
    if (interp.length > 0 && (ch === "{" || ch === "}")) {
      const top = interp[interp.length - 1]!;
      if (ch === "{") top.depth++;
      else if (top.depth > 0) top.depth--;
      else {
        interp.pop();
        const r = top.kind === "jsx" ? scanJsx(i + 1, top.jsx!) : scanString(i + 1, top.kind);
        blank(i, r.end, false);
        if (r.interp) interp.push({ kind: top.kind, depth: 0, jsx: top.jsx });
        prevSig = -2;
        i = r.end;
        continue;
      }
    }

    if (lang === "python") {
      if (ch === "#") {
        const e = src.indexOf("\n", i);
        blank(i, e < 0 ? n : e, true);
        i = e < 0 ? n : e;
        continue;
      }
      if (ch === "'" || ch === '"') {
        if (src.startsWith(ch.repeat(3), i)) startString(i, 3, ch === "'" ? "py3s" : "py3d");
        else startString(i, 1, ch === "'" ? "sq" : "dq");
        continue;
      }
      i++;
      continue;
    }

    // C-like comments.
    if (ch === "/" && src[i + 1] === "/") {
      const e = src.indexOf("\n", i);
      blank(i, e < 0 ? n : e, true);
      i = e < 0 ? n : e;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      let p = i + 2;
      let depth = 1;
      while (p < n && depth > 0) {
        if (src[p] === "*" && src[p + 1] === "/") {
          depth--;
          p += 2;
        } else if (nestedComments && src[p] === "/" && src[p + 1] === "*") {
          depth++;
          p += 2;
        } else p++;
      }
      blank(i, p, true);
      i = p;
      continue;
    }

    if (isTs) {
      if (ch === "'") {
        startString(i, 1, "sq");
        continue;
      }
      if (ch === '"') {
        startString(i, 1, "dq");
        continue;
      }
      if (ch === "`") {
        startString(i, 1, "tpl");
        continue;
      }
      const prev = prevSig >= 0 ? src[prevSig]! : prevSig === -1 ? "" : "a";
      if (ch === "<" && /[A-Za-z>]/.test(src[i + 1] ?? "")) {
        let exprPos = prev === "" || JSX_PREV_CHARS.has(prev);
        if (!exprPos && isIdentChar(prev)) {
          let s = prevSig;
          while (s > 0 && isIdentChar(src[s - 1])) s--;
          exprPos = JSX_PREV_WORDS.has(src.slice(s, prevSig + 1));
        }
        if (exprPos && looksLikeJsx(i)) {
          const st: JsxState = { tagDepth: 0, inTag: true, closing: false };
          const r = scanJsx(i + 1, st);
          blank(i, r.end, false);
          if (r.interp) interp.push({ kind: "jsx", depth: 0, jsx: st });
          prevSig = -2;
          i = r.end;
          continue;
        }
      }
      // `</` closes a JSX tag and `/>` self-closes one: never a regex.
      if (ch === "/" && src[i - 1] !== "<" && src[i + 1] !== ">") {
        let regexOk = prev === "" || REGEX_PREV_CHARS.has(prev);
        if (!regexOk && isIdentChar(prev)) {
          let s = prevSig;
          while (s > 0 && isIdentChar(src[s - 1])) s--;
          regexOk = REGEX_PREV_WORDS.has(src.slice(s, prevSig + 1));
        }
        if (regexOk) {
          let p = i + 1;
          let inClass = false;
          let end = -1;
          while (p < n && src[p] !== "\n") {
            const c = src[p];
            if (c === "\\") {
              p += 2;
              continue;
            }
            if (c === "[") inClass = true;
            else if (c === "]") inClass = false;
            else if (c === "/" && !inClass) {
              end = p + 1;
              break;
            }
            p++;
          }
          if (end > 0) {
            while (end < n && /[a-z]/i.test(src[end]!)) end++;
            blank(i, end, false);
            prevSig = -2;
            i = end;
            continue;
          }
        }
      }
    } else if (lang === "java" || lang === "kotlin") {
      if (ch === '"') {
        if (src.startsWith('"""', i)) startString(i, 3, lang === "java" ? "jtext" : "kraw");
        else startString(i, 1, lang === "java" ? "dq" : "kdq");
        continue;
      }
      if (ch === "'") {
        startString(i, 1, "sq");
        continue;
      }
    } else if (lang === "go") {
      if (ch === '"') {
        startString(i, 1, "dq");
        continue;
      }
      if (ch === "'") {
        startString(i, 1, "sq");
        continue;
      }
      if (ch === "`") {
        startString(i, 1, "goraw");
        continue;
      }
    } else if (lang === "rust") {
      if (ch === "r" && (src[i + 1] === '"' || src[i + 1] === "#")) {
        const before = src[i - 1];
        const okPrefix = !isIdentChar(before) || (before === "b" && !isIdentChar(src[i - 2]));
        if (okPrefix) {
          let h = 0;
          while (src[i + 1 + h] === "#") h++;
          if (src[i + 1 + h] === '"') {
            startString(i, 2 + h, "rsraw", h);
            continue;
          }
        }
      }
      if (ch === '"') {
        startString(i, 1, "rsdq");
        continue;
      }
      if (ch === "'") {
        // Char literal vs lifetime ('a).
        if (src[i + 1] === "\\") {
          const close = src.indexOf("'", i + 2);
          if (close > 0 && close - i <= 12) {
            blank(i, close + 1, false);
            prevSig = -2;
            i = close + 1;
            continue;
          }
        } else if (src[i + 1] !== undefined && src[i + 1] !== "\n") {
          const cp = src.codePointAt(i + 1)!;
          const w = cp > 0xffff ? 2 : 1;
          if (src[i + 1 + w] === "'") {
            blank(i, i + 2 + w, false);
            prevSig = -2;
            i = i + 2 + w;
            continue;
          }
        }
      }
    }

    prevSig = i;
    i++;
  }
  parts.push(src.slice(seg));
  return { text: parts.join(""), strNewlines };
}

// ---------------------------------------------------------------------------
// Line / depth bookkeeping
// ---------------------------------------------------------------------------

interface LineInfo {
  lineStarts: number[];
  /** Brace depth at the start of each line. */
  depthAt: number[];
  /** Paren + bracket depth at the start of each line. */
  parenAt: number[];
}

function lineInfo(m: string): LineInfo {
  const lineStarts = [0];
  const depthAt = [0];
  const parenAt = [0];
  let d = 0;
  let p = 0;
  const parenAtBrace: number[] = [];
  for (let i = 0; i < m.length; i++) {
    const c = m.charCodeAt(i);
    if (c === 123) {
      parenAtBrace.push(p);
      d++;
    } else if (c === 125) {
      if (d > 0) {
        d--;
        // Restore the paren depth seen at the matching `{` (recovers from unbalanced parens).
        p = parenAtBrace.pop() ?? p;
      }
    } else if (c === 40 || c === 91) p++;
    else if (c === 41 || c === 93) {
      if (p > 0) p--;
    } else if (c === 10) {
      lineStarts.push(i + 1);
      depthAt.push(d);
      parenAt.push(p);
    }
  }
  return { lineStarts, depthAt, parenAt };
}

function lineOf(info: LineInfo, offset: number): number {
  const starts = info.lineStarts;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Statement scanning for brace languages
// ---------------------------------------------------------------------------

const LINE_END_CONTINUES = /(?:[,=(\[:|&+\-*/.?<]|=>|->|\bextends|\bimplements)$/;
const NEXT_LINE_CONTINUES =
  /^(?:\.(?!\.\.)|\?\.|\?\?|\|\||&&|\||&|=>|->|\?|:|=(?!=)|\+|extends\b|implements\b|throws\b|where\b)/;

function continues(m: string, start: number, nl: number, allowBrace: boolean): boolean {
  // Last code before this newline, skipping blank (e.g. comment-only) lines.
  let k = nl - 1;
  while (k >= start && /\s/.test(m[k]!)) k--;
  const cur = k >= start ? m.slice(Math.max(start, k - 20), k + 1) : "";
  if (cur && LINE_END_CONTINUES.test(cur)) return true;
  let q = nl + 1;
  for (let guard = 0; q < m.length && guard < 50; guard++) {
    let e = m.indexOf("\n", q);
    if (e < 0) e = m.length;
    const t = m.slice(q, e).trim();
    if (t) return NEXT_LINE_CONTINUES.test(t) || (allowBrace && t.startsWith("{"));
    q = e + 1;
  }
  return false;
}

const TYPE_LITERAL_PREV = new Set([":", "<", ",", "|", "&"]);

function prevNonSpace(m: string, p: number, floor: number): string {
  for (let k = p - 1; k >= floor; k--) {
    const c = m[k]!;
    if (c !== " " && c !== "\t" && c !== "\n" && c !== "\r") return c;
  }
  return "";
}

function isAssign(m: string, p: number): boolean {
  const prev = m[p - 1];
  const next = m[p + 1];
  return next !== "=" && next !== ">" && !(prev !== undefined && "=!<>+-*/%&|^:?".includes(prev));
}

/**
 * Find where a declaration starting at `start` ends. In block mode the decl
 * ends at the brace closing its first top-level `{`; otherwise at `;` or a
 * newline that does not look like a continuation.
 */
function scanDecl(
  m: string,
  start: number,
  block: boolean,
  strNewlines: ReadonlySet<number>,
): { end: number; bodyOpen: number } {
  let brace = 0;
  let paren = 0;
  let bodyOpen = -1;
  let blockMode = block;
  let lines = 0;
  for (let p = start; p < m.length; p++) {
    switch (m[p]) {
      case "(":
      case "[":
        paren++;
        break;
      case ")":
      case "]":
        if (paren > 0) paren--;
        break;
      case "{":
        // In block mode, `{` right after `:`/`<`/`,`/`|`/`&` is a type literal (e.g. a return type), not the body.
        if (brace === 0 && paren === 0 && bodyOpen < 0 && !(blockMode && TYPE_LITERAL_PREV.has(prevNonSpace(m, p, start)))) {
          bodyOpen = p;
        }
        brace++;
        break;
      case "}":
        if (brace === 0) return { end: Math.max(start, p - 1), bodyOpen }; // closes an enclosing scope
        brace--;
        if (brace === 0 && paren === 0 && blockMode && bodyOpen >= 0) return { end: p, bodyOpen };
        break;
      case ";":
        if (brace === 0 && paren === 0) return { end: p, bodyOpen };
        break;
      case "=":
        if (blockMode && bodyOpen < 0 && brace === 0 && paren === 0 && isAssign(m, p)) blockMode = false;
        break;
      case "\n":
        if (strNewlines.has(p)) break; // inside a multi-line string/template
        lines++;
        if (brace === 0 && paren === 0 && !continues(m, start, p, blockMode && bodyOpen < 0)) {
          return { end: Math.max(start, p - 1), bodyOpen };
        }
        if (bodyOpen < 0 && lines > 60) return { end: Math.max(start, p - 1), bodyOpen };
        break;
    }
  }
  return { end: Math.max(start, m.length - 1), bodyOpen };
}

function clipSignature(text: string): string | undefined {
  let s = text.replace(/\s+/g, " ").trim().replace(/[;{]\s*$/, "").trim();
  if (!s) return undefined;
  if (s.length > 160) s = `${s.slice(0, 159)}…`;
  return s;
}

// ---------------------------------------------------------------------------
// Generic brace-language engine
// ---------------------------------------------------------------------------

interface Decl {
  kind: SymbolKind;
  name: string;
  exported?: boolean;
  /** The body is a `{ ... }` block (functions, classes) vs a statement. */
  block: boolean;
  /** Container: rules for members inside its body. */
  members?: Rule[];
  /** Pseudo-container whose members sit one paren level deeper (Go `type ( ... )`). */
  group?: Rule[];
  /** Re-classify as function/method when the assigned value is an arrow/function. */
  arrowCheck?: boolean;
  /** `export { ... }` list: re-export (with `from`) or local export marker. */
  exportList?: boolean;
}

interface RuleCtx {
  orig: string;
  container?: OutlineSymbol;
}

type Rule = (line: string, ctx: RuleCtx) => Decl | null;

const ARROW_VALUE =
  /^(?:async\s+)?(?:function\b|(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?\s*=>)/;

function isArrowValue(stmt: string): boolean {
  const m = /[^=!<>]=(?![=>])/.exec(stmt);
  if (!m) return false;
  return ARROW_VALUE.test(stmt.slice(m.index + 2).replace(/\s+/g, " ").trim());
}

function parseExportList(stmt: string): { names: Array<{ local: string; exported: string }>; from: boolean } {
  const open = stmt.indexOf("{");
  const close = stmt.indexOf("}", open + 1);
  const names: Array<{ local: string; exported: string }> = [];
  if (open >= 0 && close > open) {
    for (const raw of stmt.slice(open + 1, close).split(",")) {
      const t = raw.trim().replace(/^type\s+/, "");
      if (!t) continue;
      const m = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(t);
      if (m) names.push({ local: m[1]!, exported: m[2] ?? m[1]! });
    }
  }
  return { names, from: /\}\s*from\b/.test(stmt) };
}

function outlineBraces(src: string, lang: Lang, topRules: Rule[]): OutlineSymbol[] {
  const { text: masked, strNewlines } = maskDetailed(src, lang);
  const sigSrc = maskSource(src, lang, true);
  const info = lineInfo(masked);
  const mLines = masked.split("\n");
  const oLines = src.split("\n");
  const result: OutlineSymbol[] = [];
  const localExports = new Set<string>();

  interface Frame {
    end: number;
    container: boolean;
    bodyLine: number;
    depth: number;
    paren: number;
    rules: Rule[];
    list: OutlineSymbol[];
    sym?: OutlineSymbol;
  }
  const stack: Frame[] = [];

  const ANNOTATION_ONLY = /^(?:@[\w$.:]+(?:\s*\([^)]*\))?\s*)+$/;
  const annotationStart = (li: number): number => {
    let start = li;
    for (let k = li - 1; k >= 0; k--) {
      const t = mLines[k]!.trim();
      const opensParen = k + 1 < mLines.length && info.parenAt[k + 1]! > info.parenAt[k]!;
      if (t.startsWith("#[") || (t.startsWith("@") && (ANNOTATION_ONLY.test(t) || opensParen))) start = k;
      else if (!(info.parenAt[k]! > info.parenAt[li]!)) break;
    }
    return start;
  };

  for (let li = 0; li < mLines.length; li++) {
    while (stack.length > 0 && stack[stack.length - 1]!.end < li) stack.pop();
    const fr = stack[stack.length - 1];
    let rules = topRules;
    let list = result;
    let depth = 0;
    let paren = 0;
    if (fr) {
      if (!fr.container || li <= fr.bodyLine) continue;
      ({ rules, list, depth, paren } = fr);
    }
    if (info.depthAt[li] !== depth || info.parenAt[li] !== paren) continue;
    const raw = mLines[li]!;
    if (!raw.trim()) continue;
    const ml = raw.length > 1000 ? raw.slice(0, 1000) : raw;
    const ctx: RuleCtx = { orig: (oLines[li] ?? "").slice(0, 1000), container: fr?.sym };
    let decl: Decl | null = null;
    for (const rule of rules) {
      decl = rule(ml, ctx);
      if (decl) break;
    }
    if (!decl) continue;

    const startOff = info.lineStarts[li]! + (raw.length - raw.trimStart().length);
    const scan = scanDecl(masked, startOff, decl.block, strNewlines);
    const endLine = Math.max(li, lineOf(info, scan.end));

    if (decl.group) {
      stack.push({ end: endLine, container: true, bodyLine: li, depth, paren: paren + 1, rules: decl.group, list, sym: fr?.sym });
      continue;
    }

    const startLine = annotationStart(li);
    if (decl.exportList) {
      const stmt = masked.slice(startOff, scan.end + 1);
      const parsed = parseExportList(stmt);
      if (!parsed.from) {
        for (const n of parsed.names) localExports.add(n.local);
      } else {
        const sig = clipSignature(sigSrc.slice(startOff, scan.end + 1));
        for (const n of parsed.names.slice(0, 50)) {
          const s: OutlineSymbol = { kind: "export", name: n.exported, range: [startLine + 1, endLine + 1], exported: true };
          if (sig) s.signature = sig;
          list.push(s);
        }
      }
      if (endLine > li) stack.push({ end: endLine, container: false, bodyLine: li, depth, paren, rules, list });
      continue;
    }

    let kind = decl.kind;
    if (decl.arrowCheck) {
      const stmt = masked.slice(startOff, Math.min(scan.end + 1, startOff + 800));
      if (isArrowValue(stmt)) kind = fr?.sym ? "method" : "function";
    }

    const sym: OutlineSymbol = { kind, name: decl.name, range: [startLine + 1, endLine + 1] };
    if (decl.exported !== undefined) sym.exported = decl.exported;
    const bodyLine = scan.bodyOpen >= 0 ? lineOf(info, scan.bodyOpen) : -1;
    let sigEnd: number;
    const fnLike = decl.block || kind === "function" || kind === "method";
    const nearBody = scan.bodyOpen >= 0 && bodyLine - li <= 6;
    const arrowAt = kind !== decl.kind && scan.bodyOpen < 0 ? masked.indexOf("=>", startOff) : -1;
    if (fnLike && nearBody) sigEnd = scan.bodyOpen;
    else if (arrowAt >= 0 && arrowAt <= scan.end) sigEnd = arrowAt + 2;
    else if (endLine - li <= 3) sigEnd = scan.end + 1;
    else if (nearBody) sigEnd = scan.bodyOpen;
    else {
      const e = sigSrc.indexOf("\n", startOff);
      sigEnd = e < 0 ? sigSrc.length : e;
    }
    const sig = clipSignature(sigSrc.slice(startOff, sigEnd));
    if (sig) sym.signature = sig;
    list.push(sym);

    if (decl.members && scan.bodyOpen >= 0) {
      sym.children = [];
      stack.push({
        end: endLine,
        container: true,
        bodyLine,
        depth: depth + 1,
        paren,
        rules: decl.members,
        list: sym.children,
        sym,
      });
    } else if (endLine > li) {
      stack.push({ end: endLine, container: false, bodyLine: li, depth, paren, rules, list });
    }
  }

  if (localExports.size > 0) {
    for (const s of result) if (localExports.has(s.name)) s.exported = true;
  }
  return result;
}

/** Build a rule from a regex and a mapper. */
function rule(re: RegExp, build: (m: RegExpExecArray, ctx: RuleCtx) => Decl | null): Rule {
  return (line, ctx) => {
    const m = re.exec(line);
    return m ? build(m, ctx) : null;
  };
}

// ---------------------------------------------------------------------------
// TypeScript / JavaScript
// ---------------------------------------------------------------------------

const TS_ID = String.raw`[A-Za-z_$][\w$]*`;
const TS_DECOR = String.raw`(?:@[\w$.]+(?:\([^)]*\))?\s+)*`;
const TS_MOD = String.raw`(?:(?:public|private|protected|static|readonly|abstract|override|async|declare|accessor)\s+)*`;

const TS_IFACE_MEMBERS: Rule[] = [
  rule(new RegExp(String.raw`^\s*(?:readonly\s+)?(${TS_ID})\s*\??\s*(?:<[^>]*>)?\s*\(`), (m) => ({
    kind: "method",
    name: m[1]!,
    block: false,
  })),
  rule(new RegExp(String.raw`^\s*(?:readonly\s+)?(${TS_ID})\s*\??\s*:`), (m) => ({
    kind: "property",
    name: m[1]!,
    block: false,
  })),
];

const TS_CLASS_MEMBERS: Rule[] = [
  rule(new RegExp(String.raw`^\s*${TS_DECOR}${TS_MOD}(?:get|set)\s+(#?${TS_ID})\s*\(`), (m) => ({
    kind: "method",
    name: m[1]!,
    block: true,
  })),
  rule(new RegExp(String.raw`^\s*${TS_DECOR}${TS_MOD}\*?\s*(#?${TS_ID})\s*\??\s*(?:<[^>]*>)?\s*\(`), (m) => ({
    kind: "method",
    name: m[1]!,
    block: true,
  })),
  rule(new RegExp(String.raw`^\s*${TS_DECOR}${TS_MOD}(#?${TS_ID})\s*[?!]?\s*(?::|=|;|$)`), (m) => ({
    kind: "property",
    name: m[1]!,
    block: false,
    arrowCheck: true,
  })),
];

const TS_TOP: Rule[] = [];
TS_TOP.push(
  rule(/^\s*export\s+(?:type\s+)?\*\s*(?:as\s+([\w$]+)\s*)?from\b/, (m) => ({
    kind: "export",
    name: m[1] ?? "*",
    exported: true,
    block: false,
  })),
  rule(/^\s*export\s+(?:type\s+)?\{/, () => ({ kind: "export", name: "", block: false, exportList: true })),
  rule(
    new RegExp(
      String.raw`^\s*${TS_DECOR}(export\s+)?(default\s+)?(?:declare\s+)?(?:abstract\s+)?class\b(?:\s+(?!extends\b|implements\b)(${TS_ID}))?`,
    ),
    (m) => ({
      kind: "class",
      name: m[3] ?? (m[2] ? "default" : "(anonymous)"),
      exported: !!m[1],
      block: true,
      members: TS_CLASS_MEMBERS,
    }),
  ),
  rule(new RegExp(String.raw`^\s*(export\s+)?(?:default\s+)?(?:declare\s+)?interface\s+(${TS_ID})`), (m) => ({
    kind: "interface",
    name: m[2]!,
    exported: !!m[1],
    block: true,
    members: TS_IFACE_MEMBERS,
  })),
  rule(new RegExp(String.raw`^\s*(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+(${TS_ID})`), (m) => ({
    kind: "enum",
    name: m[2]!,
    exported: !!m[1],
    block: true,
  })),
  rule(new RegExp(String.raw`^\s*(export\s+)?(?:declare\s+)?type\s+(${TS_ID})\s*(?:<|=)`), (m) => ({
    kind: "type",
    name: m[2]!,
    exported: !!m[1],
    block: false,
  })),
  rule(
    new RegExp(String.raw`^\s*(export\s+)?(default\s+)?(?:declare\s+)?(?:async\s+)?function\b\s*\*?\s*(${TS_ID})?`),
    (m) => ({
      kind: "function",
      name: m[3] ?? "default",
      exported: !!m[1],
      block: true,
    }),
  ),
  rule(
    new RegExp(String.raw`^\s*(export\s+)?(?:declare\s+)?(namespace|module)\s+(${TS_ID}(?:\.${TS_ID})*)`),
    (m) => ({
      kind: m[2] === "namespace" ? "namespace" : "module",
      name: m[3]!,
      exported: !!m[1],
      block: true,
      members: TS_TOP,
    }),
  ),
  (line, ctx) => {
    if (!/^\s*(?:export\s+)?declare\s+module\s/.test(line)) return null;
    const m = /module\s+(['"])([^'"]+)\1/.exec(ctx.orig);
    return m ? { kind: "module", name: m[2]!, block: true, members: TS_TOP } : null;
  },
  rule(/^\s*declare\s+global\b/, () => ({ kind: "namespace", name: "global", block: true, members: TS_TOP })),
  rule(new RegExp(String.raw`^\s*(export\s+)?(?:declare\s+)?(const|let|var)\s+(${TS_ID})\b`), (m) => ({
    kind: m[2] === "const" ? "const" : "variable",
    name: m[3]!,
    exported: !!m[1],
    block: false,
    arrowCheck: true,
  })),
  rule(/^\s*export\s+default\b/, () => ({ kind: "const", name: "default", exported: true, block: false })),
  rule(/^\s*module\.exports\s*=/, () => ({ kind: "const", name: "module.exports", exported: true, block: false })),
  rule(new RegExp(String.raw`^\s*(?:module\.)?exports\.(${TS_ID})\s*=(?!=)`), (m) => ({
    kind: "const",
    name: m[1]!,
    exported: true,
    block: false,
    arrowCheck: true,
  })),
);

// ---------------------------------------------------------------------------
// Java
// ---------------------------------------------------------------------------

const J_ANN = String.raw`(?:@[\w.]+(?:\([^)]*\))?\s+)*`;
const J_MOD = String.raw`(?:(?:public|private|protected|static|final|abstract|sealed|non-sealed|strictfp|default|synchronized|native|transient|volatile)\s+)*`;
const J_TYPE = String.raw`[\w.$]+(?:\s*<[^;{}()=]*>)?(?:\s*\[\s*\])*`;
const J_NOT_TYPES = new Set(["return", "new", "throw", "else", "case", "package", "import", "yield", "goto"]);

const JAVA_MEMBERS: Rule[] = [];
const javaTypeDecl = rule(
  new RegExp(String.raw`^\s*${J_ANN}(${J_MOD})(class|interface|enum|record|@interface)\s+(\w+)`),
  (m, ctx) => {
    const kw = m[2]!;
    const kind: SymbolKind = kw === "enum" ? "enum" : kw === "interface" || kw === "@interface" ? "interface" : "class";
    const d: Decl = { kind, name: m[3]!, block: true, members: JAVA_MEMBERS };
    if (!ctx.container) d.exported = /\bpublic\b/.test(m[1]!);
    return d;
  },
);
const JAVA_TOP: Rule[] = [javaTypeDecl];
JAVA_MEMBERS.push(
  javaTypeDecl,
  rule(new RegExp(String.raw`^\s*${J_ANN}${J_MOD}(?:<[^>]*>\s*)?(\w+)\s*\(`), (m, ctx) =>
    ctx.container && m[1] === ctx.container.name ? { kind: "method", name: m[1]!, block: true } : null,
  ),
  rule(new RegExp(String.raw`^\s*${J_ANN}${J_MOD}(?:<[^>]*>\s*)?(${J_TYPE})\s+(\w+)\s*\(`), (m) =>
    J_NOT_TYPES.has(m[1]!) ? null : { kind: "method", name: m[2]!, block: true },
  ),
  rule(new RegExp(String.raw`^\s*${J_ANN}${J_MOD}(${J_TYPE})\s+(\w+)\s*(?:=|;|,|$)`), (m) =>
    J_NOT_TYPES.has(m[1]!) ? null : { kind: "property", name: m[2]!, block: false },
  ),
);

// ---------------------------------------------------------------------------
// Kotlin
// ---------------------------------------------------------------------------

const K_ANN = String.raw`(?:@[\w.:]+(?:\([^)]*\))?\s+)*`;
const K_MOD = String.raw`(?:(?:public|private|protected|internal|open|abstract|final|sealed|data|enum|annotation|inner|value|inline|override|suspend|tailrec|operator|infix|external|actual|expect|const|lateinit|companion|crossinline|noinline)\s+)*`;
const K_NAME = String.raw`(\w+|\`[^\`]+\`)`;

const kotlinExported = (mods: string, ctx: RuleCtx): boolean | undefined =>
  ctx.container ? undefined : !/\b(?:private|internal)\b/.test(mods);

const KOTLIN_MEMBERS: Rule[] = [];
KOTLIN_MEMBERS.push(
  rule(new RegExp(String.raw`^\s*${K_ANN}(${K_MOD})(fun\s+interface|class|interface|object)\b(?:\s+${K_NAME})?`), (m, ctx) => {
    const mods = m[1]!;
    const kw = m[2]!;
    let name = m[3];
    if (!name) {
      if (kw === "object" && /\bcompanion\b/.test(mods)) name = "Companion";
      else return null;
    }
    const kind: SymbolKind = /\benum\b/.test(mods)
      ? "enum"
      : kw.endsWith("interface")
        ? "interface"
        : kw === "object"
          ? "object"
          : "class";
    const d: Decl = { kind, name, block: true, members: KOTLIN_MEMBERS };
    const exp = kotlinExported(mods, ctx);
    if (exp !== undefined) d.exported = exp;
    return d;
  }),
  rule(new RegExp(String.raw`^\s*${K_ANN}(${K_MOD})fun\s+(?:<[^>]*>\s*)?(?:[\w.<>?*, ]+?\.)?${K_NAME}\s*\(`), (m, ctx) => {
    const d: Decl = { kind: ctx.container ? "method" : "function", name: m[2]!, block: true };
    const exp = kotlinExported(m[1]!, ctx);
    if (exp !== undefined) d.exported = exp;
    return d;
  }),
  rule(new RegExp(String.raw`^\s*${K_ANN}(${K_MOD})(val|var)\s+(?:<[^>]*>\s*)?(?:[\w<>?]+\.)?${K_NAME}`), (m, ctx) => {
    const d: Decl = {
      kind: ctx.container ? "property" : m[2] === "val" ? "const" : "variable",
      name: m[3]!,
      block: false,
    };
    const exp = kotlinExported(m[1]!, ctx);
    if (exp !== undefined) d.exported = exp;
    return d;
  }),
  rule(new RegExp(String.raw`^\s*(${K_MOD})typealias\s+(\w+)`), (m, ctx) => {
    const d: Decl = { kind: "type", name: m[2]!, block: false };
    const exp = kotlinExported(m[1]!, ctx);
    if (exp !== undefined) d.exported = exp;
    return d;
  }),
);
const KOTLIN_TOP = KOTLIN_MEMBERS;

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

const goExported = (name: string): boolean => /^[A-Z]/.test(name);

const GO_IFACE_MEMBERS: Rule[] = [
  rule(/^\s*(\w+)\s*\(/, (m) => ({ kind: "method", name: m[1]!, exported: goExported(m[1]!), block: false })),
];
const GO_TYPE_GROUP: Rule[] = [
  rule(/^\s*(\w+)(?:\[[^\]]*\])?\s+(struct|interface)\b/, (m) => ({
    kind: m[2] === "struct" ? "struct" : "interface",
    name: m[1]!,
    exported: goExported(m[1]!),
    block: true,
    members: m[2] === "interface" ? GO_IFACE_MEMBERS : undefined,
  })),
  rule(/^\s*(\w+)\b/, (m) => ({ kind: "type", name: m[1]!, exported: goExported(m[1]!), block: false })),
];
const goValueGroup = (kind: SymbolKind): Rule[] => [
  rule(/^\s*([A-Za-z_]\w*)\b/, (m) =>
    m[1] === "_" ? null : { kind, name: m[1]!, exported: goExported(m[1]!), block: false },
  ),
];
const GO_CONST_GROUP = goValueGroup("const");
const GO_VAR_GROUP = goValueGroup("variable");

const GO_TOP: Rule[] = [
  rule(/^func\s*\(([^)]*)\)\s*(\w+)/, (m) => {
    // `(p *Pair[K, V])` → "Pair": drop type params before splitting off the receiver name.
    const recv = (m[1]!.replace(/\[.*$/s, "").trim().split(/\s+/).pop() ?? "").replace(/^\*/, "");
    return {
      kind: "method",
      name: recv ? `${recv}.${m[2]}` : m[2]!,
      exported: goExported(m[2]!),
      block: true,
    };
  }),
  rule(/^func\s+(\w+)/, (m) => ({ kind: "function", name: m[1]!, exported: goExported(m[1]!), block: true })),
  rule(/^type\s*\(/, () => ({ kind: "type", name: "", block: false, group: GO_TYPE_GROUP })),
  rule(/^type\s+(\w+)(?:\[[^\]]*\])?\s+(struct|interface)\b/, (m) => ({
    kind: m[2] === "struct" ? "struct" : "interface",
    name: m[1]!,
    exported: goExported(m[1]!),
    block: true,
    members: m[2] === "interface" ? GO_IFACE_MEMBERS : undefined,
  })),
  rule(/^type\s+(\w+)/, (m) => ({ kind: "type", name: m[1]!, exported: goExported(m[1]!), block: false })),
  rule(/^(const|var)\s*\(/, (m) => ({
    kind: "const",
    name: "",
    block: false,
    group: m[1] === "const" ? GO_CONST_GROUP : GO_VAR_GROUP,
  })),
  rule(/^(const|var)\s+([A-Za-z_]\w*)/, (m) => ({
    kind: m[1] === "const" ? "const" : "variable",
    name: m[2]!,
    exported: goExported(m[2]!),
    block: false,
  })),
];

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

const R_VIS = String.raw`(pub(?:\s*\([^)]*\))?\s+)?`;
const R_FN_MODS = String.raw`(?:(?:default|const|async|unsafe|extern(?:\s+0)?)\s+)*`;

const rustFn = rule(new RegExp(String.raw`^\s*${R_VIS}${R_FN_MODS}fn\s+(\w+)`), (m, ctx) => ({
  kind: ctx.container?.kind === "impl" || ctx.container?.kind === "trait" ? "method" : "function",
  name: m[2]!,
  exported: !!m[1],
  block: true,
}));
const rustType = rule(new RegExp(String.raw`^\s*${R_VIS}type\s+(\w+)`), (m) => ({
  kind: "type",
  name: m[2]!,
  exported: !!m[1],
  block: false,
}));
const rustConst = rule(new RegExp(String.raw`^\s*${R_VIS}(?:const|static)\s+(?:mut\s+)?(\w+)\s*:`), (m) => ({
  kind: "const",
  name: m[2]!,
  exported: !!m[1],
  block: false,
}));

const RUST_IMPL_MEMBERS: Rule[] = [rustFn, rustType, rustConst];

/** `impl<T: X> Trait for Type<T> where ...` → "Trait for Type<T>". */
function rustImplName(line: string): string {
  let rest = line.replace(/^\s*(?:unsafe\s+)?impl\b/, "").trimStart();
  if (rest.startsWith("<")) {
    let depth = 0;
    let k = 0;
    for (; k < rest.length; k++) {
      if (rest[k] === "<") depth++;
      else if (rest[k] === ">" && rest[k - 1] !== "-" && --depth === 0) break;
    }
    rest = rest.slice(k + 1);
  }
  const cut = rest.search(/\{|\bwhere\b/);
  return (cut >= 0 ? rest.slice(0, cut) : rest).replace(/\s+/g, " ").trim() || "impl";
}

const RUST_TOP: Rule[] = [];
RUST_TOP.push(
  rustFn,
  rule(new RegExp(String.raw`^\s*${R_VIS}(?:unsafe\s+)?(?:auto\s+)?(struct|enum|union|trait)\s+(\w+)`), (m) => {
    const kw = m[2]!;
    return {
      kind: kw === "enum" ? "enum" : kw === "trait" ? "trait" : "struct",
      name: m[3]!,
      exported: !!m[1],
      block: true,
      members: kw === "trait" ? RUST_IMPL_MEMBERS : undefined,
    };
  }),
  rule(/^\s*(?:unsafe\s+)?impl\b/, (_m, ctx) => ({
    kind: "impl",
    name: rustImplName(ctx.orig),
    block: true,
    members: RUST_IMPL_MEMBERS,
  })),
  rule(new RegExp(String.raw`^\s*${R_VIS}mod\s+(\w+)`), (m) => ({
    kind: "module",
    name: m[2]!,
    exported: !!m[1],
    block: true,
    members: RUST_TOP,
  })),
  rustType,
  rustConst,
  rule(/^\s*macro_rules!\s*(\w+)/, (m) => ({ kind: "function", name: `${m[1]}!`, block: true })),
);

// ---------------------------------------------------------------------------
// Python (indentation based)
// ---------------------------------------------------------------------------

function indentWidth(line: string): number {
  let w = 0;
  for (const ch of line) {
    if (ch === " ") w++;
    else if (ch === "\t") w += 8 - (w % 8);
    else break;
  }
  return w;
}

function outlinePython(src: string): OutlineSymbol[] {
  const masked = maskSource(src, "python");
  const sigSrc = maskSource(src, "python", true);
  const info = lineInfo(masked);
  const mLines = masked.split("\n");
  const oLines = src.split("\n");
  const n = mLines.length;
  const result: OutlineSymbol[] = [];

  interface Frame {
    sym: OutlineSymbol;
    end: number;
    isClass: boolean;
    bodyIndent?: number;
  }
  const stack: Frame[] = [];

  /** Last line of a (possibly bracket-continued) logical line starting at li. */
  const logicalEnd = (li: number): number => {
    let k = li;
    while (k + 1 < n && info.parenAt[k + 1]! > 0) k++;
    return k;
  };

  for (let li = 0; li < n; li++) {
    while (stack.length > 0 && stack[stack.length - 1]!.end < li) stack.pop();
    const ml = mLines[li]!;
    if (!ml.trim() || info.parenAt[li]! > 0) continue;
    const ind = indentWidth(ml);
    const fr = stack[stack.length - 1];
    if (fr) {
      if (!fr.isClass) continue;
      fr.bodyIndent ??= ind;
      if (ind !== fr.bodyIndent) continue;
    } else if (ind !== 0) continue;
    const list = fr ? fr.sym.children! : result;

    const m = /^\s*(async\s+)?(def|class)\s+([A-Za-z_]\w*)/.exec(ml);
    if (m) {
      const name = m[3]!;
      const headerEnd = logicalEnd(li);
      const headerLine = mLines[headerEnd]!;
      const colon = headerLine.lastIndexOf(":");
      const oneLiner = colon >= 0 && headerLine.slice(colon + 1).trim() !== "";
      let end = headerEnd;
      if (!oneLiner) {
        for (let k = headerEnd + 1; k < n; k++) {
          const t = mLines[k]!;
          if (!t.trim()) {
            const o = oLines[k] ?? "";
            // Inside a multi-line string (not a comment) and indented: part of the body.
            if (o.trim() && !o.trim().startsWith("#") && indentWidth(o) > ind) end = k;
            continue;
          }
          if (info.parenAt[k]! > 0 || indentWidth(t) > ind) end = k;
          else break;
        }
      }
      let start = li;
      for (let k = li - 1; k >= 0; k--) {
        const t = mLines[k]!;
        if (t.trim().startsWith("@") && indentWidth(t) === ind) start = k;
        else if (!(info.parenAt[k]! > 0)) break;
      }
      const isClass = m[2] === "class";
      const sym: OutlineSymbol = {
        kind: isClass ? "class" : fr ? "method" : "function",
        name,
        range: [start + 1, end + 1],
      };
      if (!fr) sym.exported = !name.startsWith("_");
      const sigStart = info.lineStarts[li]! + (ml.length - ml.trimStart().length);
      let sigEnd: number;
      if (colon >= 0) sigEnd = info.lineStarts[headerEnd]! + colon;
      else sigEnd = info.lineStarts[headerEnd]! + headerLine.length;
      const sig = clipSignature(sigSrc.slice(sigStart, sigEnd));
      if (sig) sym.signature = sig;
      if (isClass) sym.children = [];
      list.push(sym);
      stack.push({ sym, end, isClass });
      continue;
    }

    // Assignments: UPPER_CASE module constants / __all__, and class attributes.
    const assign = fr
      ? /^\s*([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)|^\s*([A-Za-z_]\w*)\s*:\s*\S/.exec(ml)
      : /^([A-Z_][A-Z0-9_]*|__all__)\s*(?::[^=]*)?=(?!=)/.exec(ml);
    if (assign) {
      const name = (assign[1] ?? assign[2])!;
      const end = logicalEnd(li);
      const sym: OutlineSymbol = { kind: fr ? "property" : "const", name, range: [li + 1, end + 1] };
      if (!fr) sym.exported = !name.startsWith("_") || name === "__all__";
      const lineEnd = li + 1 < n ? info.lineStarts[li + 1]! - 1 : sigSrc.length;
      const sig = clipSignature(sigSrc.slice(info.lineStarts[li]!, lineEnd));
      if (sig) sym.signature = sig;
      list.push(sym);
      if (end > li) stack.push({ sym, end, isClass: false });
    }
  }
  return result;
}
