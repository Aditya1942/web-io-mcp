/**
 * Parser and matcher for the `*** Begin Patch` format coding models already know.
 * Pure text in, text out; the apply_patch tool does the file work.
 */

export class PatchError extends Error {}

export interface Hunk {
  /** Text after `@@`: a line to find before matching, such as a function signature. */
  anchor: string;
  lines: Array<{ op: " " | "-" | "+"; text: string }>;
  atEnd: boolean;
}

export type PatchOp =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

const HEADER = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const MOVE = /^\*\*\* Move to: (.+)$/;
const END_OF_FILE = "*** End of File";

export function parsePatch(patch: string): PatchOp[] {
  const lines = patch.trim().split(/\r?\n/);
  if (lines[0]?.trim() !== "*** Begin Patch" || lines.at(-1)?.trim() !== "*** End Patch") {
    throw new PatchError("Patch must start with `*** Begin Patch` and end with `*** End Patch`.");
  }
  const last = lines.length - 1;
  const ops: PatchOp[] = [];
  let i = 1;
  const atHeader = () => i >= last || HEADER.test(lines[i]!);

  while (i < last) {
    if (lines[i]!.trim() === "") {
      i++;
      continue;
    }
    const header = HEADER.exec(lines[i]!);
    if (!header) throw new PatchError(`Patch line ${i + 1}: expected a \`*** Add/Update/Delete File:\` header.`);
    const path = header[2]!.trim();
    i++;

    if (header[1] === "Delete") {
      ops.push({ kind: "delete", path });
    } else if (header[1] === "Add") {
      const content: string[] = [];
      for (; !atHeader(); i++) {
        const line = lines[i]!;
        if (line.startsWith("+")) content.push(line.slice(1));
        else if (line.trim() !== "") throw new PatchError(`Patch line ${i + 1}: every line of an added file must start with "+".`);
      }
      ops.push({ kind: "add", path, content: content.length ? `${content.join("\n")}\n` : "" });
    } else {
      const moveTo = i < last ? MOVE.exec(lines[i]!)?.[1]?.trim() : undefined;
      if (moveTo) i++;
      const hunks: Hunk[] = [];
      while (!atHeader()) {
        const hunk: Hunk = { anchor: "", lines: [], atEnd: false };
        if (lines[i]!.startsWith("@@")) {
          // Unified-diff line numbers are ignored; only text after them is an anchor.
          hunk.anchor = lines[i]!.slice(2).replace(/^ -\d+(,\d+)? \+\d+(,\d+)? @@/, "").trim();
          i++;
        }
        for (; !atHeader() && !lines[i]!.startsWith("@@"); i++) {
          const line = lines[i]!;
          if (line === END_OF_FILE) {
            hunk.atEnd = true;
            i++;
            break;
          }
          const op = line[0] ?? "";
          if (line === "") hunk.lines.push({ op: " ", text: "" });
          else if (op === " " || op === "-" || op === "+") hunk.lines.push({ op, text: line.slice(1) });
          else throw new PatchError(`Patch line ${i + 1}: hunk lines must start with " ", "-" or "+".`);
        }
        // Blank lines that only separate sections are not context.
        if (!hunk.atEnd) for (let j = i - 1; lines[j] === "" && hunk.lines.length; j--) hunk.lines.pop();
        if (hunk.lines.some((l) => l.op !== " ")) hunks.push(hunk);
        else if (hunk.lines.length) throw new PatchError(`Update of ${path} has a hunk that changes nothing.`);
      }
      if (!hunks.length && !moveTo) throw new PatchError(`Update of ${path} has no changes.`);
      ops.push({ kind: "update", path, moveTo, hunks });
    }
  }
  if (!ops.length) throw new PatchError("Patch has no file sections.");
  return ops;
}

/** Positions at or after `from` where `needle` matches, comparing lines through `norm`. */
function findAll(hay: string[], needle: string[], from: number, norm: (s: string) => string): number[] {
  const wanted = needle.map(norm);
  const hits: number[] = [];
  for (let i = from; i + wanted.length <= hay.length; i++) {
    if (wanted.every((line, j) => norm(hay[i + j]!) === line)) hits.push(i);
  }
  return hits;
}

/** Apply hunks in order. Throws rather than guessing when a hunk is missing or ambiguous. */
export function applyHunks(source: string, hunks: Hunk[], label: string): string {
  const crlf = source.includes("\r\n");
  const lines = source.split("\n");
  const finalNewline = lines.at(-1) === "";
  if (finalNewline) lines.pop();
  const out: string[] = [];
  let cursor = 0;
  const exact = (s: string) => s.replace(/\r$/, "");
  const loose = (s: string) => s.trimEnd();

  hunks.forEach((hunk, n) => {
    const where = `${label}, hunk ${n + 1}`;
    let from = cursor;
    if (hunk.anchor) {
      const at = lines.findIndex((l, i) => i >= cursor && l.trim() === hunk.anchor);
      const found = at >= 0 ? at : lines.findIndex((l, i) => i >= cursor && l.includes(hunk.anchor));
      if (found < 0) throw new PatchError(`${where}: anchor "@@ ${hunk.anchor}" not found after the previous hunk.`);
      from = found;
    }

    const old = hunk.lines.filter((l) => l.op !== "+").map((l) => l.text);
    let start: number;
    if (old.length === 0) {
      start = hunk.anchor && !hunk.atEnd ? from + 1 : lines.length;
    } else {
      let hits = findAll(lines, old, from, exact);
      if (!hits.length) hits = findAll(lines, old, from, loose);
      if (hunk.atEnd) hits = hits.filter((h) => h + old.length === lines.length);
      if (!hits.length) {
        throw new PatchError(`${where}: context not found. Re-read the file and copy its lines exactly.`);
      }
      if (hits.length > 1 && !hunk.anchor) {
        throw new PatchError(
          `${where}: context matches ${hits.length} places (lines ${hits.slice(0, 5).map((h) => h + 1).join(", ")}). Add more context or an "@@ <line above>" anchor.`,
        );
      }
      start = hits[0]!;
    }

    out.push(...lines.slice(cursor, start));
    cursor = start;
    for (const line of hunk.lines) {
      if (line.op === "+") out.push(crlf ? `${line.text}\r` : line.text);
      else if (line.op === " ") out.push(lines[cursor++]!);
      else cursor++;
    }
  });
  out.push(...lines.slice(cursor));
  return out.length ? out.join("\n") + (finalNewline || source === "" ? "\n" : "") : "";
}
