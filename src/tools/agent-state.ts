import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { budgetText, truncationMeta } from "../util/format.js";
import { ensureGitExclude } from "../util/git-exclude.js";
import { READ_ONLY_ANNOTATIONS, ToolError, jsonResult, safeHandler, type ToolContext } from "./common.js";

const PLAN_MAX_BYTES = 256 * 1024;
const ENTRY_MAX_BYTES = 8 * 1024;
const MEMORY_READ_BYTES = 64 * 1024;
const HEADER = /^## (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)(?: \[([^\]]*)\])?\s*$/;

export interface MemoryEntry {
  /** "" for hand-written text without a timestamp header. */
  timestamp: string;
  tags: string[];
  text: string;
}

/**
 * Parse memory.md into entries, oldest first. Text before the first timestamp header
 * (e.g. a hand-written file) becomes an entry with an empty timestamp.
 */
export function parseMemory(content: string): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  let current: { timestamp: string; tags: string[]; lines: string[] } = { timestamp: "", tags: [], lines: [] };
  const flush = () => {
    const text = current.lines.join("\n").trim();
    if (current.timestamp || text) entries.push({ timestamp: current.timestamp, tags: current.tags, text });
  };
  for (const line of content.split(/\r?\n/)) {
    const m = HEADER.exec(line);
    if (m) {
      flush();
      const tags = (m[2] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
      current = { timestamp: m[1]!, tags, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  flush();
  return entries;
}

function renderEntry(e: MemoryEntry): string {
  if (!e.timestamp) return `${e.text}\n`;
  return `## ${e.timestamp}${e.tags.length ? ` [${e.tags.join(", ")}]` : ""}\n${e.text}\n`;
}

export function registerAgentStateTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;

  /**
   * Resolve `<root>/.agent/<name>` through the sandbox so a `.agent` symlink that
   * points outside the root (or at .git) is refused.
   */
  async function agentFile(rootRef: string | undefined, name: string, forWrite: boolean) {
    const root = sandbox.getRoot(rootRef);
    const target = await sandbox.resolveSafePath(path.join(root.path, ".agent", name), { root: root.alias, forWrite });
    if (target.root.path !== root.path) throw new ToolError("The .agent directory resolves outside this project root.");
    return { root, target };
  }

  async function readIfExists(abs: string): Promise<string | undefined> {
    try {
      return await fs.readFile(abs, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  const rootArg = z.string().optional().describe("Project root alias.");

  // ------------------------------------------------------------------ plan_get
  server.registerTool(
    "plan_get",
    {
      title: "Get plan",
      description: "Read the working plan saved with plan_set (.agent/plan.md in the project). Check it when resuming work.",
      inputSchema: { root: rootArg },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("plan_get", async ({ root }) => {
      const { target } = await agentFile(root, "plan.md", false);
      const content = await readIfExists(target.absolute);
      const body = budgetText(content ?? "", {
        maxBytes: Math.min(PLAN_MAX_BYTES, config.maxOutputBytes),
        stripAnsi: false,
        hint: "Plan truncated; it is larger than this server's output limit.",
      });
      return jsonResult({ exists: content !== undefined, path: target.display, content: body.text, ...truncationMeta(body) });
    }),
  );

  // --------------------------------------------------------------- memory_read
  server.registerTool(
    "memory_read",
    {
      title: "Read memory",
      description:
        "Read notes saved with memory_append, newest first. Filter with query (every word must appear in the text or tags, case-insensitive) and/or tag.",
      inputSchema: {
        root: rootArg,
        query: z.string().max(500).optional().describe("Words that must all appear."),
        tag: z.string().regex(/^[\w-]{1,32}$/).optional().describe("Only entries with this tag."),
        limit: z.number().int().min(1).max(200).default(20).describe("Most entries to return (default 20)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("memory_read", async ({ root, query, tag, limit }) => {
      const { target } = await agentFile(root, "memory.md", false);
      const all = parseMemory((await readIfExists(target.absolute)) ?? "");
      const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const wantTag = tag?.toLowerCase();
      const matched = all
        .filter((e) => !wantTag || e.tags.some((t) => t.toLowerCase() === wantTag))
        .filter((e) => {
          const hay = `${e.text}\n${e.tags.join(" ")}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        })
        .reverse();
      const shown = matched.slice(0, limit);
      // Whole entries until the budget is reached; the first one is cut if it alone is too big.
      const maxBytes = Math.min(MEMORY_READ_BYTES, config.maxOutputBytes);
      const pieces: string[] = [];
      let used = 0;
      for (const e of shown) {
        const piece = (pieces.length ? "\n" : "") + renderEntry(e);
        const size = Buffer.byteLength(piece, "utf8");
        if (used + size > maxBytes) break;
        pieces.push(piece);
        used += size;
      }
      const hint = "Output truncated; narrow with query, tag or limit.";
      let body = budgetText(pieces.join(""), { maxBytes: Number.MAX_SAFE_INTEGER });
      let returned = pieces.length;
      if (shown.length && !pieces.length) {
        body = budgetText(renderEntry(shown[0]!), { maxBytes, hint });
        returned = 1;
      } else if (pieces.length < shown.length) {
        body = { ...body, truncated: true, hint: `Showing ${pieces.length} of ${shown.length} entries. ${hint}` };
      }
      return jsonResult({
        totalEntries: all.length,
        matchedEntries: matched.length,
        returnedEntries: returned,
        content: body.text,
        ...truncationMeta(body),
      });
    }),
  );

  if (config.readOnly) return;

  // ------------------------------------------------------------------ plan_set
  server.registerTool(
    "plan_set",
    {
      title: "Set plan",
      description:
        "Save the working plan (Markdown, e.g. a checklist of steps) to .agent/plan.md in the project, replacing the previous plan. The file is kept out of git.",
      inputSchema: {
        content: z.string().max(PLAN_MAX_BYTES).describe("Full plan content (max 256 KiB)."),
        root: rootArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    safeHandler("plan_set", async ({ content, root }) => {
      if (config.readOnly) throw new ToolError("Server is in read-only mode.");
      const bytes = Buffer.byteLength(content, "utf8");
      if (bytes > PLAN_MAX_BYTES) throw new ToolError(`Plan is ${bytes} bytes; the limit is ${PLAN_MAX_BYTES}.`);
      const { root: r, target } = await agentFile(root, "plan.md", true);
      await fs.mkdir(path.dirname(target.absolute), { recursive: true });
      const tmp = path.join(path.dirname(target.absolute), `.plan.md.${crypto.randomBytes(6).toString("hex")}.tmp`);
      try {
        await fs.writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
        await fs.rename(tmp, target.absolute);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      await ensureGitExclude(r.path, ".agent/");
      return jsonResult({ saved: target.display, bytes });
    }),
  );

  // ------------------------------------------------------------- memory_append
  server.registerTool(
    "memory_append",
    {
      title: "Append memory",
      description:
        "Save a durable note (a decision, a gotcha, a command that works) to .agent/memory.md in the project, with optional tags. Read notes back with memory_read. The file is kept out of git.",
      inputSchema: {
        entry: z.string().trim().min(1).max(ENTRY_MAX_BYTES).describe("The note (max 8 KiB)."),
        tags: z.array(z.string().regex(/^[\w-]{1,32}$/)).max(10).optional().describe("Up to 10 tags of letters, digits, _ or -."),
        root: rootArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safeHandler("memory_append", async ({ entry, tags, root }) => {
      if (config.readOnly) throw new ToolError("Server is in read-only mode.");
      const bytes = Buffer.byteLength(entry, "utf8");
      if (bytes > ENTRY_MAX_BYTES) throw new ToolError(`Entry is ${bytes} bytes; the limit is ${ENTRY_MAX_BYTES}.`);
      const { root: r, target } = await agentFile(root, "memory.md", true);
      // Indent lines that look like entry headers so the note cannot split itself.
      const text = entry
        .split(/\r?\n/)
        .map((l) => (HEADER.test(l) ? ` ${l}` : l))
        .join("\n");
      const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      const block = renderEntry({ timestamp, tags: [...new Set(tags ?? [])], text });
      await fs.mkdir(path.dirname(target.absolute), { recursive: true });
      const existing = (await readIfExists(target.absolute)) ?? "";
      const sep = existing === "" ? "" : existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
      await fs.appendFile(target.absolute, sep + block, "utf8");
      await ensureGitExclude(r.path, ".agent/");
      return jsonResult({ saved: target.display, timestamp, tags: tags ?? [] });
    }),
  );
}
