/**
 * Lightweight YAML frontmatter parser for SKILL.md / rule files.
 *
 * Handles the subset that appears in practice: top-level `key: value` pairs with
 * plain, single- or double-quoted scalars (quoted values may span lines), block
 * scalars (`|`, `>`, with `-`/`+` chomping), plain multi-line continuation,
 * flow lists (`[a, b]`), block lists (`- item`), and booleans/numbers.
 * Nested mappings are kept as raw indented text so they never break parsing.
 */

export type FrontmatterValue = string | number | boolean | null | FrontmatterValue[];

export interface ParsedDocument {
  data: Record<string, FrontmatterValue>;
  body: string;
  hasFrontmatter: boolean;
}

const OPEN = /^\uFEFF?---[ \t]*\r?\n/;

export function parseFrontmatter(source: string): ParsedDocument {
  const open = OPEN.exec(source);
  if (!open) return { data: {}, body: source, hasFrontmatter: false };

  const rest = source.slice(open[0].length);
  const close = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!close) return { data: {}, body: source, hasFrontmatter: false };

  const yaml = rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length);
  let data: Record<string, FrontmatterValue> = {};
  try {
    data = parseYamlSubset(yaml);
  } catch {
    data = {};
  }
  return { data, body, hasFrontmatter: true };
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function stripComment(value: string): string {
  // Only strip ` #` comments outside quotes (plain scalars).
  const idx = value.search(/\s#/);
  return idx === -1 ? value : value.slice(0, idx);
}

function coerceScalar(raw: string): FrontmatterValue {
  const v = raw.trim();
  if (v === "" || v === "~" || v === "null") return v === "" ? "" : null;
  if (v === "true" || v === "True") return true;
  if (v === "false" || v === "False") return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

function unquoteDouble(s: string): string {
  return s.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/g, (_, esc: string) => {
    switch (esc[0]) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "u":
        return String.fromCharCode(parseInt(esc.slice(1), 16));
      default:
        return esc;
    }
  });
}

/** Fold quoted multi-line content: line breaks become spaces, blank lines become \n. */
function foldQuotedLines(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reduce((acc, line, i) => {
      if (i === 0) return line;
      if (line === "") return `${acc}\n`;
      return acc.endsWith("\n") ? acc + line : `${acc} ${line}`;
    }, "");
}

function parseFlowList(raw: string): FrontmatterValue[] {
  const inner = raw.trim().slice(1, -1);
  if (!inner.trim()) return [];
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const c of inner) {
    if (quote) {
      if (c === quote) quote = null;
      else current += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ",") {
      items.push(current);
      current = "";
    } else current += c;
  }
  items.push(current);
  return items.map((i) => coerceScalar(i));
}

export function parseYamlSubset(yaml: string): Record<string, FrontmatterValue> {
  const lines = yaml.split(/\r?\n/);
  const out: Record<string, FrontmatterValue> = {};
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#") || indentOf(line) > 0) {
      i++;
      continue;
    }
    const m = /^([A-Za-z0-9_.-]+)\s*:(?:\s+|$)(.*)$/.exec(line);
    if (!m) {
      i++;
      continue;
    }
    const key = m[1]!;
    let rest = m[2]!;
    i++;

    // Block scalar: | or > with optional chomping indicator.
    const block = /^([|>])([+-]?)\d*\s*(#.*)?$/.exec(rest.trim());
    if (block) {
      const collected: string[] = [];
      let blockIndent = -1;
      while (i < lines.length) {
        const l = lines[i]!;
        if (l.trim() === "") {
          collected.push("");
          i++;
          continue;
        }
        const ind = indentOf(l);
        if (blockIndent === -1) blockIndent = ind;
        if (ind < blockIndent || ind === 0) break;
        collected.push(l.slice(blockIndent));
        i++;
      }
      let text: string;
      if (block[1] === "|") {
        text = collected.join("\n");
      } else {
        // Folded: single newlines → spaces, blank lines → newline.
        text = collected.reduce((acc, l, idx) => {
          if (idx === 0) return l;
          if (l === "") return `${acc}\n`;
          return acc.endsWith("\n") || acc === "" ? acc + l : `${acc} ${l}`;
        }, "");
      }
      // Frontmatter values are metadata, so trailing newlines are always trimmed
      // regardless of the chomping indicator (`|-`, `|+`, `>-` all parse the same).
      out[key] = text.replace(/\n+$/, "");
      continue;
    }

    const trimmed = rest.trim();

    // Quoted scalar, possibly spanning multiple lines.
    if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
      const q = trimmed[0]!;
      let buf = trimmed.slice(1);
      const findClose = (s: string): number => {
        for (let k = 0; k < s.length; k++) {
          if (q === '"' && s[k] === "\\") {
            k++;
            continue;
          }
          if (s[k] === q) {
            if (q === "'" && s[k + 1] === "'") {
              k++;
              continue;
            }
            return k;
          }
        }
        return -1;
      };
      let closeIdx = findClose(buf);
      while (closeIdx === -1 && i < lines.length) {
        buf += `\n${lines[i]!}`;
        i++;
        closeIdx = findClose(buf);
      }
      const content = closeIdx === -1 ? buf : buf.slice(0, closeIdx);
      const folded = foldQuotedLines(content);
      out[key] = q === '"' ? unquoteDouble(folded) : folded.replace(/''/g, "'");
      continue;
    }

    // Flow list.
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      out[key] = parseFlowList(trimmed);
      continue;
    }

    // Empty value: block list, nested mapping, or null.
    if (trimmed === "") {
      const items: FrontmatterValue[] = [];
      const nested: string[] = [];
      while (i < lines.length && (lines[i]!.trim() === "" || indentOf(lines[i]!) > 0 || /^-\s/.test(lines[i]!))) {
        const l = lines[i]!;
        const item = /^\s*-\s+(.*)$/.exec(l);
        if (item) items.push(coerceScalar(stripComment(item[1]!).replace(/^(["'])(.*)\1$/, "$2")));
        else if (l.trim()) nested.push(l.trim());
        i++;
      }
      out[key] = items.length ? items : nested.length ? nested.join("\n") : null;
      continue;
    }

    // Plain scalar with possible indented continuation lines.
    rest = stripComment(rest);
    while (i < lines.length && lines[i]!.trim() !== "" && indentOf(lines[i]!) > 0) {
      rest += ` ${stripComment(lines[i]!.trim())}`;
      i++;
    }
    out[key] = coerceScalar(rest);
  }
  return out;
}

export function asString(v: FrontmatterValue | undefined): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v.map(String).join(", ");
  const s = String(v).trim();
  return s || undefined;
}
