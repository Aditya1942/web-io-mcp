/**
 * Compact unified-diff generator for edit previews.
 *
 * Common leading/trailing lines are trimmed first, then the changed middle is
 * diffed with an LCS table when it is small enough; otherwise it is reported
 * as a single replaced block. Output is capped to keep tool responses compact.
 */

type Op = { type: " " | "-" | "+"; line: string; oldNo: number; newNo: number };

const MAX_LCS_CELLS = 4_000_000;
/** Minified files can hold megabytes on one line. */
const MAX_LINE_CHARS = 1000;

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function diffOps(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: Op[] = [];
  for (let i = 0; i < start; i++) ops.push({ type: " ", line: a[i]!, oldNo: i + 1, newNo: i + 1 });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;

  if (n > 0 && m > 0 && (n + 1) * (m + 1) <= MAX_LCS_CELLS) {
    const w = m + 1;
    const table = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * w + j] =
          midA[i] === midB[j]
            ? table[(i + 1) * w + j + 1]! + 1
            : Math.max(table[(i + 1) * w + j]!, table[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        ops.push({ type: " ", line: midA[i]!, oldNo: start + i + 1, newNo: start + j + 1 });
        i++;
        j++;
      } else if (i < n && (j >= m || table[(i + 1) * w + j]! >= table[i * w + j + 1]!)) {
        // Prefer deletions first so hunks read as "-old" then "+new".
        ops.push({ type: "-", line: midA[i]!, oldNo: start + i + 1, newNo: start + j });
        i++;
      } else {
        ops.push({ type: "+", line: midB[j]!, oldNo: start + i, newNo: start + j + 1 });
        j++;
      }
    }
  } else {
    for (let i = 0; i < n; i++) ops.push({ type: "-", line: midA[i]!, oldNo: start + i + 1, newNo: start });
    for (let j = 0; j < m; j++) ops.push({ type: "+", line: midB[j]!, oldNo: start + n, newNo: start + j + 1 });
  }

  for (let k = 0; k < a.length - endA; k++) {
    ops.push({ type: " ", line: a[endA + k]!, oldNo: endA + k + 1, newNo: endB + k + 1 });
  }
  return ops;
}

export interface DiffSummary {
  diff: string;
  added: number;
  removed: number;
  truncated: boolean;
}

export function unifiedDiff(
  oldText: string,
  newText: string,
  fileLabel: string,
  opts: { context?: number; maxLines?: number } = {},
): DiffSummary {
  const context = opts.context ?? 3;
  const maxLines = opts.maxLines ?? 400;
  const ops = diffOps(splitLines(oldText), splitLines(newText));

  const added = ops.filter((o) => o.type === "+").length;
  const removed = ops.filter((o) => o.type === "-").length;
  if (added === 0 && removed === 0) return { diff: "", added, removed, truncated: false };

  // Group changes into hunks with surrounding context.
  const changeIdx = ops.map((o, i) => (o.type === " " ? -1 : i)).filter((i) => i >= 0);
  const hunks: Array<[number, number]> = [];
  for (const idx of changeIdx) {
    const lo = Math.max(0, idx - context);
    const hi = Math.min(ops.length - 1, idx + context);
    const last = hunks[hunks.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else hunks.push([lo, hi]);
  }

  const out: string[] = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`];
  let truncated = false;
  for (const [lo, hi] of hunks) {
    const slice = ops.slice(lo, hi + 1);
    const oldCount = slice.filter((o) => o.type !== "+").length;
    const newCount = slice.filter((o) => o.type !== "-").length;
    const first = slice[0]!;
    // For a pure insertion/deletion the "start" of the empty side is the line before it.
    const oldStart = first.type === "+" ? first.oldNo + (oldCount ? 1 : 0) : first.oldNo;
    const newStart = first.type === "-" ? first.newNo + (newCount ? 1 : 0) : first.newNo;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const o of slice) {
      if (out.length >= maxLines) {
        truncated = true;
        break;
      }
      const line = o.line.length > MAX_LINE_CHARS ? `${o.line.slice(0, MAX_LINE_CHARS)}…` : o.line;
      out.push(`${o.type}${line}`);
    }
    if (truncated) break;
  }
  if (truncated) out.push(`... diff truncated (${added} additions, ${removed} deletions total)`);
  return { diff: out.join("\n"), added, removed, truncated };
}
