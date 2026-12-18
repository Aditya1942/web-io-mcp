/**
 * Shared output formatting so every tool response stays inside a predictable
 * context budget: ANSI codes stripped, size capped on a line/char boundary, and
 * structured metadata telling the client what was cut and how to get the rest.
 */

// CSI / OSC / single-character escape sequences.
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

export interface BudgetOptions {
  /** Max UTF-8 bytes kept (default 64 KiB). */
  maxBytes?: number;
  /** Max lines kept (default unlimited). */
  maxLines?: number;
  /** Keep the end of the text instead of the start (logs, command output). */
  fromEnd?: boolean;
  /** Strip ANSI escape codes first (default true). */
  stripAnsi?: boolean;
  /** Continuation hint shown when truncated, e.g. "Call read_file with startLine=401". */
  hint?: string;
}

export interface Budgeted {
  text: string;
  truncated: boolean;
  totalLines: number;
  totalBytes: number;
  /** Lines actually returned. */
  shownLines: number;
  /** Present only when truncated. */
  hint?: string;
}

export const DEFAULT_BUDGET_BYTES = 64 * 1024;

/** Cut a UTF-8 buffer without splitting a multibyte character. */
function cutBytes(text: string, maxBytes: number, fromEnd: boolean): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  if (!fromEnd) {
    let end = maxBytes;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
    return buf.subarray(0, end).toString("utf8");
  }
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

function countLines(text: string): number {
  if (text === "") return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.endsWith("\n") ? n - 1 : n;
}

/** Apply a line + byte budget to text, returning the kept text and truncation metadata. */
export function budgetText(input: string, opts: BudgetOptions = {}): Budgeted {
  const text = opts.stripAnsi === false ? input : stripAnsi(input);
  const maxBytes = opts.maxBytes ?? DEFAULT_BUDGET_BYTES;
  const totalBytes = Buffer.byteLength(text, "utf8");
  const totalLines = countLines(text);
  let out = text;

  if (opts.maxLines !== undefined && totalLines > opts.maxLines) {
    const lines = text.split("\n");
    if (text.endsWith("\n")) lines.pop();
    out = (opts.fromEnd ? lines.slice(-opts.maxLines) : lines.slice(0, opts.maxLines)).join("\n");
  }
  if (Buffer.byteLength(out, "utf8") > maxBytes) {
    out = cutBytes(out, maxBytes, !!opts.fromEnd);
    // Prefer a clean line boundary when one is reasonably close.
    const nl = opts.fromEnd ? out.indexOf("\n") : out.lastIndexOf("\n");
    if (nl > 0 && (opts.fromEnd ? nl < out.length / 4 : nl > (out.length * 3) / 4)) {
      out = opts.fromEnd ? out.slice(nl + 1) : out.slice(0, nl);
    }
  }

  const truncated = out.length !== text.length;
  const result: Budgeted = { text: out, truncated, totalLines, totalBytes, shownLines: countLines(out) };
  if (truncated) {
    result.hint =
      opts.hint ??
      `Output truncated: showing ${result.shownLines} of ${totalLines} lines (${totalBytes} bytes). Narrow the request to see more.`;
  }
  return result;
}

/** Truncation metadata to merge into a JSON result; empty object when nothing was cut. */
export function truncationMeta(b: Budgeted): Record<string, unknown> {
  return b.truncated
    ? { truncated: true, totalLines: b.totalLines, totalBytes: b.totalBytes, shownLines: b.shownLines, hint: b.hint }
    : {};
}

/** The `[truncated] {json}` footer line appended to text results; "" when nothing was cut. */
export function truncationFooter(meta: Record<string, unknown>): string {
  return Object.keys(meta).length ? `\n[truncated] ${JSON.stringify(meta)}` : "";
}

/**
 * Like budgetText, but keeps a small head and the tail (command output: the start
 * shows what ran, the end shows how it failed). `headBytes` defaults to 1/5 of maxBytes.
 */
export function budgetHeadTail(input: string, opts: BudgetOptions & { headBytes?: number } = {}): Budgeted {
  const text = opts.stripAnsi === false ? input : stripAnsi(input);
  const maxBytes = opts.maxBytes ?? DEFAULT_BUDGET_BYTES;
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) return budgetText(text, { ...opts, stripAnsi: false });
  const headBytes = Math.min(opts.headBytes ?? Math.floor(maxBytes / 5), maxBytes);
  const head = budgetText(text, { maxBytes: headBytes, stripAnsi: false }).text;
  const tail = budgetText(text, { maxBytes: maxBytes - headBytes, fromEnd: true, stripAnsi: false }).text;
  const omittedBytes = totalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
  const out = `${head}\n... ${omittedBytes} bytes omitted ...\n${tail}`;
  const totalLines = budgetText(text, { maxBytes: Number.MAX_SAFE_INTEGER, stripAnsi: false }).totalLines;
  const shownLines = budgetText(head, { stripAnsi: false, maxBytes: Number.MAX_SAFE_INTEGER }).shownLines +
    budgetText(tail, { stripAnsi: false, maxBytes: Number.MAX_SAFE_INTEGER }).shownLines;
  return {
    text: out,
    truncated: true,
    totalLines,
    totalBytes,
    shownLines,
    hint:
      opts.hint ??
      `Output truncated: showing the first and last parts (${shownLines} of ${totalLines} lines, ${totalBytes} bytes).`,
  };
}
