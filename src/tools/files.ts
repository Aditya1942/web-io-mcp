import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import crypto from "node:crypto";
import { z } from "zod";
import { capabilitiesOf } from "../config.js";
import { assertTextFile, isBinaryBuffer, isBinaryFile } from "../security/sandbox.js";
import { budgetText, truncationFooter } from "../util/format.js";
import { walk } from "../util/walk.js";
import { unifiedDiff } from "../util/diff.js";
import {
  READ_ONLY_ANNOTATIONS,
  ToolError,
  describeError,
  jsonResult,
  safeHandler,
  textResult,
  type ToolContext,
} from "./common.js";

const MAX_LIST_ENTRIES = 1000;
const MAX_BATCH_FILES = 100;
/** Largest file that can be read in parts. */
const READ_HARD_LIMIT = 200 * 1024 * 1024;

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function numberLines(lines: string[], firstLineNo: number, totalLines: number): string {
  const width = String(Math.max(totalLines, firstLineNo + lines.length)).length;
  return lines.map((l, i) => `${String(firstLineNo + i).padStart(width, " ")}\t${l}`).join("\n");
}

/** Write atomically: temp file in the same directory, then rename. Keeps the existing mode unless given one. */
export async function atomicWrite(absPath: string, content: string | Buffer, mode?: number): Promise<void> {
  try {
    mode ??= (await fs.stat(absPath)).mode;
  } catch {
    /* new file */
  }
  const tmp = path.join(path.dirname(absPath), `.${path.basename(absPath)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", mode: mode ?? 0o644, flag: "wx" });
    if (mode !== undefined) await fs.chmod(tmp, mode);
    await fs.rename(tmp, absPath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

export function registerFileTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;
  const pathDesc =
    "Absolute path, `alias:relative/path`, or a path relative to the root (when only one root is configured or `root` is given).";
  const rootArg = z.string().optional().describe("Project root alias to resolve relative paths against.");
  const maxBytesArg = z
    .number()
    .int()
    .min(256)
    .max(Math.max(256, config.maxReadBytes))
    .optional()
    .describe(`Most bytes of text to return (default and max ${formatSize(config.maxReadBytes)}).`);

  /**
   * Read one file or line range, returning at most `maxBytes` of its text. A binary
   * file yields a small JSON description instead of garbled bytes. When the byte cap
   * cuts the range, the text ends with a `[truncated] {...}` line carrying
   * totalLines, totalBytes, shownLines and nextStartLine.
   */
  async function readRange(
    file: { path: string; startLine?: number; endLine?: number },
    root: string | undefined,
    maxBytes: number,
  ): Promise<{ text: string; bytes: number }> {
    const { startLine, endLine } = file;
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      throw new ToolError("endLine must be >= startLine.");
    }
    const target = await sandbox.resolveSafePath(file.path, { mustExist: true, root });
    const st = await fs.stat(target.absolute);
    if (st.isDirectory()) throw new ToolError(`${target.display} is a directory, not a file. Use list_dir.`);
    if (!st.isFile()) throw new ToolError(`${target.display} is not a regular file.`);
    if (await isBinaryFile(target.absolute)) {
      const text = JSON.stringify({
        path: target.display,
        binary: true,
        sizeBytes: st.size,
        message: `Binary file (${formatSize(st.size)}); contents not shown. Text tools only read text files.`,
      });
      return { text, bytes: Buffer.byteLength(text, "utf8") };
    }
    if (st.size > READ_HARD_LIMIT) {
      throw new ToolError(`${target.display} is too large (${formatSize(st.size)}) to read; use grep_search.`);
    }

    const from = startLine ?? 1;
    const to = endLine ?? Number.POSITIVE_INFINITY;
    const selected: string[] = [];
    let total = 0;
    let bytes = 0;
    let cappedAt: number | undefined;
    let clipped = false;

    const rl = readline.createInterface({
      input: createReadStream(target.absolute, { encoding: "utf8", highWaterMark: 1024 * 1024 }),
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    for await (const line of rl) {
      total++;
      if (total < from || total > to || cappedAt !== undefined) continue;
      const lineBytes = Buffer.byteLength(line, "utf8") + 1;
      if (bytes + lineBytes <= maxBytes) {
        selected.push(line);
        bytes += lineBytes;
      } else if (selected.length === 0) {
        // One line over the cap: show its start, or callers could never get past it.
        selected.push(budgetText(line, { maxBytes, stripAnsi: false }).text);
        bytes = maxBytes;
        clipped = true;
        cappedAt = total + 1;
      } else {
        cappedAt = total;
      }
    }

    if (total === 0) return { text: `${target.display} (empty file, 0 lines)`, bytes };
    if (from > total) throw new ToolError(`startLine ${from} is beyond the end of the file (${total} lines).`);

    const lastShown = from + selected.length - 1;
    let text = `${target.display} (lines ${from}-${lastShown} of ${total})\n${numberLines(selected, from, total)}`;
    if (clipped) text += `\n... line ${from} was cut at ${formatSize(maxBytes)}.`;
    if (cappedAt !== undefined && cappedAt <= Math.min(to, total)) {
      const hint = `Call read_file with startLine=${cappedAt} to continue.`;
      text += `\n... output capped at ${formatSize(maxBytes)}; continue with startLine=${cappedAt}.`;
      text += truncationFooter({
        truncated: true,
        totalLines: total,
        totalBytes: st.size,
        shownLines: selected.length,
        nextStartLine: cappedAt,
        hint,
      });
    } else if (lastShown < total) {
      text += `\n... ${total - lastShown} more line${total - lastShown === 1 ? "" : "s"}`;
    }
    return { text, bytes };
  }

  /** Check a write and describe it without touching the disk. */
  async function prepareWrite(p: string, root: string | undefined, content: string) {
    const target = await sandbox.resolveSafePath(p, { root, forWrite: true });
    const newBytes = Buffer.byteLength(content, "utf8");
    if (newBytes > config.maxFileBytes) {
      throw new ToolError(
        `Content for ${target.display} is ${formatSize(newBytes)}, above the ${formatSize(config.maxFileBytes)} limit.`,
      );
    }
    let previous: string | undefined;
    if (target.exists) {
      const st = await fs.stat(target.absolute);
      if (st.isDirectory()) throw new ToolError(`${target.display} is a directory.`);
      if (st.size <= config.maxFileBytes) {
        const buf = await fs.readFile(target.absolute);
        if (!isBinaryBuffer(buf)) previous = buf.toString("utf8");
      }
    }
    const lineCount = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
    const size = `(${formatSize(newBytes)}, ${lineCount} line${lineCount === 1 ? "" : "s"})`;
    return { target, content, previous, size };
  }

  async function commitWrite({ target, content }: Awaited<ReturnType<typeof prepareWrite>>): Promise<void> {
    await fs.mkdir(path.dirname(target.absolute), { recursive: true });
    // Re-validate after mkdir in case a directory was swapped for a symlink meanwhile.
    await sandbox.resolveSafePath(target.absolute, { forWrite: true });
    await atomicWrite(target.absolute, content);
  }

  // ---------------------------------------------------------------- list_roots
  server.registerTool(
    "list_roots",
    {
      title: "List project roots",
      description:
        "List the project roots this server may access (alias, absolute path, whether it exists, whether it is a git repo) and the server's active capabilities. Call this first to discover valid paths.",
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("list_roots", async () => {
      const roots = await Promise.all(
        sandbox.roots.map(async (r) => {
          const exists = await fs
            .stat(r.path)
            .then((s) => s.isDirectory())
            .catch(() => false);
          const isGitRepo = exists
            ? await fs
                .stat(path.join(r.path, ".git"))
                .then(() => true)
                .catch(() => false)
            : false;
          return { alias: r.alias, path: r.path, exists, isGitRepo };
        }),
      );
      return jsonResult({
        roots,
        capabilities: capabilitiesOf(config),
        pathSyntax: "Use absolute paths, `alias:relative/path`, or relative paths when only one root exists.",
      });
    }),
  );

  // ---------------------------------------------------------------- list_dir
  server.registerTool(
    "list_dir",
    {
      title: "List directory",
      description:
        "List files and folders as an indented tree. Directories end with '/'. Skips node_modules, .git, dist, build, .next and similar by default. Sensitive files (.env, keys, credentials) are shown by name only, marked `[sensitive: access denied]`.",
      inputSchema: {
        path: z.string().optional().describe(`Directory to list (defaults to the root). ${pathDesc}`),
        root: rootArg,
        depth: z.number().int().min(1).max(5).default(2).describe("Recursion depth (1-5, default 2)."),
        includeIgnored: z.boolean().default(false).describe("Include normally-ignored dirs like node_modules/.git."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("list_dir", async ({ path: p, root, depth, includeIgnored }) => {
      const target = await sandbox.resolveSafePath(p ?? (root ? `${sandbox.getRoot(root).alias}:` : ""), {
        mustExist: true,
        allowRoot: true,
        root,
        skipDenyCheck: true,
      });
      const st = await fs.stat(target.absolute);
      if (!st.isDirectory()) throw new ToolError(`${target.display} is not a directory.`);

      const lines: string[] = [`${target.display}/`];
      let count = 0;
      let truncated = false;
      for await (const entry of walk(target.absolute, { maxDepth: depth, includeIgnored })) {
        if (count >= MAX_LIST_ENTRIES) {
          truncated = true;
          break;
        }
        count++;
        const indent = "  ".repeat(entry.depth);
        if (entry.isDirectory) {
          lines.push(`${indent}${entry.relative.split("/").pop()}/`);
        } else if (sandbox.isDenied(target.relative ? `${target.relative}/${entry.relative}` : entry.relative)) {
          // Name only: its size and contents stay private.
          lines.push(`${indent}${entry.relative.split("/").pop()} [sensitive: access denied]`);
        } else {
          let size = "";
          try {
            size = ` (${formatSize((await fs.stat(entry.absolute)).size)})`;
          } catch {
            size = entry.isSymlink ? " (broken symlink)" : "";
          }
          lines.push(`${indent}${entry.relative.split("/").pop()}${entry.isSymlink ? " ->" : ""}${size}`);
        }
      }
      if (truncated) lines.push(`... truncated after ${MAX_LIST_ENTRIES} entries; list a subdirectory or reduce depth.`);
      if (count === 0) lines.push("  (empty)");
      return textResult(lines.join("\n"));
    }),
  );

  // ---------------------------------------------------------------- read_file
  server.registerTool(
    "read_file",
    {
      title: "Read file",
      description:
        `Read a UTF-8 text file. Returns line-numbered content (\`<n>\\t<line>\`) plus the total line count. Use startLine/endLine (1-indexed, inclusive) for part of a file. One call returns up to ${formatSize(config.maxReadBytes)} (or maxBytes); a longer file ends with a \`[truncated] {...}\` line giving totalLines and nextStartLine to continue from. A binary file returns {binary: true, sizeBytes} instead of its bytes.`,
      inputSchema: {
        path: z.string().describe(`File to read. ${pathDesc}`),
        root: rootArg,
        startLine: z.number().int().min(1).optional().describe("First line to return (1-indexed)."),
        endLine: z.number().int().min(1).optional().describe("Last line to return (inclusive)."),
        maxBytes: maxBytesArg,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("read_file", async ({ path: p, root, startLine, endLine, maxBytes }) =>
      textResult((await readRange({ path: p, startLine, endLine }, root, maxBytes ?? config.maxReadBytes)).text),
    ),
  );

  // ---------------------------------------------------------------- read_files
  server.registerTool(
    "read_files",
    {
      title: "Read several files",
      description: `Read up to ${MAX_BATCH_FILES} text files, or line ranges of them, in one call. Much faster than repeated read_file calls. Each file is formatted like read_file (binary files are described, not dumped); one that fails is reported in place without failing the rest. The whole result is capped at ${formatSize(config.maxReadBytes)} (or maxBytes).`,
      inputSchema: {
        files: z
          .array(
            z.object({
              path: z.string().describe(`File to read. ${pathDesc}`),
              startLine: z.number().int().min(1).optional().describe("First line to return (1-indexed)."),
              endLine: z.number().int().min(1).optional().describe("Last line to return (inclusive)."),
            }),
          )
          .min(1)
          .max(MAX_BATCH_FILES),
        root: rootArg,
        maxBytes: maxBytesArg,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("read_files", async ({ files, root, maxBytes }) => {
      const parts: string[] = [];
      let budget = maxBytes ?? config.maxReadBytes;
      for (const [i, file] of files.entries()) {
        if (budget <= 0) {
          parts.push(`Size cap reached. Not read: ${files.slice(i).map((f) => f.path).join(", ")}`);
          break;
        }
        try {
          const { text, bytes } = await readRange(file, root, budget);
          parts.push(text);
          budget -= bytes;
        } catch (err) {
          parts.push(`${file.path}: Error: ${describeError(err)}`);
        }
      }
      return textResult(parts.join("\n\n"));
    }),
  );

  // ---------------------------------------------------------------- write_file
  if (!config.readOnly) {
    server.registerTool(
      "write_file",
      {
        title: "Write file",
        description:
          "Create a new file or fully overwrite an existing one with the given UTF-8 content. Parent directories are created as needed. Prefer edit_file for targeted changes to existing files. Use dryRun to preview.",
        inputSchema: {
          path: z.string().describe(`File to write. ${pathDesc}`),
          root: rootArg,
          content: z.string().describe("Full file content to write."),
          dryRun: z.boolean().default(false).describe("Report what would change without writing."),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      safeHandler("write_file", async ({ path: p, root, content, dryRun }) => {
        if (config.readOnly) throw new ToolError("Server is in read-only mode.");
        const write = await prepareWrite(p, root, content);
        const { target, previous, size } = write;
        const verb = dryRun ? `[dry run] Would ${target.exists ? "overwrite" : "create"}` : target.exists ? "Overwrote" : "Created";
        let summary = `${verb} ${target.display} ${size}`;
        if (previous !== undefined) {
          const d = unifiedDiff(previous, content, target.relative, { maxLines: 120 });
          summary += d.diff ? `\n+${d.added} -${d.removed}\n${d.diff}` : "\n(no content changes)";
        }
        if (!dryRun) await commitWrite(write);
        return textResult(summary);
      }),
    );

    // ------------------------------------------------------------ write_files
    server.registerTool(
      "write_files",
      {
        title: "Write several files",
        description: `Create or fully overwrite up to ${MAX_BATCH_FILES} files in one call. Much faster than repeated write_file calls. Every path and size is checked before anything is written. Returns one line per file, without diffs.`,
        inputSchema: {
          files: z
            .array(
              z.object({
                path: z.string().describe(`File to write. ${pathDesc}`),
                content: z.string().describe("Full file content to write."),
              }),
            )
            .min(1)
            .max(MAX_BATCH_FILES),
          root: rootArg,
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      safeHandler("write_files", async ({ files, root }) => {
        const writes = [];
        const seen = new Set<string>();
        for (const file of files) {
          const write = await prepareWrite(file.path, root, file.content);
          if (seen.has(write.target.absolute)) throw new ToolError(`${write.target.display} is listed more than once.`);
          seen.add(write.target.absolute);
          writes.push(write);
        }
        const lines: string[] = [];
        for (const write of writes) {
          const { target, size } = write;
          try {
            await commitWrite(write);
          } catch (err) {
            throw new ToolError(
              [`Stopped at ${target.display}: ${describeError(err)}`, "Already written:", ...(lines.length ? lines : ["(none)"])].join("\n"),
            );
          }
          lines.push(`${target.exists ? "Overwrote" : "Created"} ${target.display} ${size}`);
        }
        return textResult(lines.join("\n"));
      }),
    );

    // -------------------------------------------------------------- edit_file
    server.registerTool(
      "edit_file",
      {
        title: "Edit file",
        description:
          "Apply exact-match search/replace edits to a text file. Each `oldText` must match exactly once (including whitespace and indentation) unless `replaceAll` is true. Edits apply in order; if any edit fails, nothing is written. Returns a unified diff.",
        inputSchema: {
          path: z.string().describe(`File to edit. ${pathDesc}`),
          root: rootArg,
          edits: z
            .array(
              z.object({
                oldText: z.string().min(1).describe("Exact text to find. Include enough context to be unique."),
                newText: z.string().describe("Replacement text."),
                replaceAll: z.boolean().default(false).describe("Replace every occurrence instead of requiring one."),
              }),
            )
            .min(1)
            .max(50)
            .describe("Ordered list of replacements."),
          dryRun: z.boolean().default(false).describe("Preview the diff without writing."),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      safeHandler("edit_file", async ({ path: p, root, edits, dryRun }) => {
        if (config.readOnly) throw new ToolError("Server is in read-only mode.");
        const target = await sandbox.resolveSafePath(p, { mustExist: true, root, forWrite: true });
        const size = await assertTextFile(target.absolute, target.display);
        if (size > config.maxFileBytes) {
          throw new ToolError(`${target.display} is ${formatSize(size)}, above the ${formatSize(config.maxFileBytes)} limit.`);
        }

        const original = await fs.readFile(target.absolute, "utf8");
        const usesCrlf = original.includes("\r\n");
        let updated = original;
        const report: string[] = [];

        edits.forEach((edit, i) => {
          let oldText = edit.oldText;
          let newText = edit.newText;
          let count = countOccurrences(updated, oldText);
          // Tolerate LF-only edit text against CRLF files.
          if (count === 0 && usesCrlf && !oldText.includes("\r\n") && oldText.includes("\n")) {
            const crlfOld = oldText.replace(/\n/g, "\r\n");
            const crlfCount = countOccurrences(updated, crlfOld);
            if (crlfCount > 0) {
              oldText = crlfOld;
              newText = newText.replace(/\r?\n/g, "\r\n");
              count = crlfCount;
            }
          }
          if (count === 0) {
            throw new ToolError(
              `Edit #${i + 1}: oldText not found in ${target.display}. Re-read the file and match whitespace/indentation exactly.`,
            );
          }
          if (count > 1 && !edit.replaceAll) {
            throw new ToolError(
              `Edit #${i + 1}: oldText matches ${count} locations in ${target.display}. Add surrounding context to make it unique, or set replaceAll: true.`,
            );
          }
          updated = edit.replaceAll ? updated.split(oldText).join(newText) : updated.replace(oldText, () => newText);
          report.push(`#${i + 1}: ${count} replacement${count === 1 ? "" : "s"}`);
        });

        if (updated === original) return textResult(`No changes: edits produced identical content for ${target.display}.`);
        if (Buffer.byteLength(updated, "utf8") > config.maxFileBytes) {
          throw new ToolError(`Edited content would exceed the ${formatSize(config.maxFileBytes)} limit.`);
        }

        const d = unifiedDiff(original, updated, target.relative, { maxLines: 200 });
        if (!dryRun) await atomicWrite(target.absolute, updated);
        return textResult(
          `${dryRun ? "[dry run] Would edit" : "Edited"} ${target.display}: ${report.join(", ")} (+${d.added} -${d.removed})\n${d.diff}`,
        );
      }),
    );
  }

  // ---------------------------------------------------------------- delete_file
  if (config.allowDelete && !config.readOnly) {
    server.registerTool(
      "delete_file",
      {
        title: "Delete file",
        description: "Delete a single file. Directories are never deleted.",
        inputSchema: {
          path: z.string().describe(`File to delete. ${pathDesc}`),
          root: rootArg,
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      safeHandler("delete_file", async ({ path: p, root }) => {
        if (config.readOnly || !config.allowDelete) throw new ToolError("Deletion is disabled on this server.");
        const target = await sandbox.resolveSafePath(p, { mustExist: true, root, forWrite: true });
        const st = await fs.lstat(target.absolute);
        if (st.isDirectory()) throw new ToolError(`${target.display} is a directory; only files can be deleted.`);
        await fs.unlink(target.absolute);
        return textResult(`Deleted ${target.display} (${formatSize(st.size)})`);
      }),
    );
  }
}
