import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assertTextFile, type SafePath } from "../security/sandbox.js";
import { unifiedDiff } from "../util/diff.js";
import { PatchError, applyHunks, parsePatch } from "../util/patch.js";
import { ToolError, describeError, safeHandler, textResult, type ToolContext } from "./common.js";
import { atomicWrite, formatSize } from "./files.js";

/** One planned disk change. `content` undefined means remove the file. */
interface Change {
  target: SafePath;
  content: string | Buffer | undefined;
  mode?: number;
}

const FORMAT = `Format:
*** Begin Patch
*** Update File: src/a.ts
*** Move to: src/b.ts        (optional, renames)
@@ function greet() {        (optional line to search from)
 unchanged context line
-removed line
+added line
*** Add File: src/new.ts
+every line starts with +
*** Delete File: src/old.ts
*** End Patch`;

export function registerPatchTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;
  if (config.readOnly) return;

  async function readForChange(target: SafePath, textOnly: boolean): Promise<{ buf: Buffer; mode: number }> {
    if (textOnly) await assertTextFile(target.absolute, target.display);
    const st = await fs.stat(target.absolute);
    if (!st.isFile()) throw new ToolError(`${target.display} is not a regular file.`);
    if (st.size > config.maxFileBytes) {
      throw new ToolError(`${target.display} is ${formatSize(st.size)}, above the ${formatSize(config.maxFileBytes)} limit.`);
    }
    return { buf: await fs.readFile(target.absolute), mode: st.mode };
  }

  /** Make every change, or put back the ones already made and throw. */
  async function commit(changes: Change[]): Promise<void> {
    const undo: Array<() => Promise<unknown>> = [];
    try {
      // Writes first: if one fails, no original has been removed yet.
      const ordered = [...changes.filter((c) => c.content !== undefined), ...changes.filter((c) => c.content === undefined)];
      for (const { target, content, mode } of ordered) {
        const before = target.exists ? await readForChange(target, false) : undefined;
        if (content === undefined) {
          await fs.unlink(target.absolute);
        } else {
          await fs.mkdir(path.dirname(target.absolute), { recursive: true });
          // Re-validate after mkdir in case a directory was swapped for a symlink meanwhile.
          await sandbox.resolveSafePath(target.absolute, { forWrite: true });
          await atomicWrite(target.absolute, content, mode);
        }
        undo.push(() =>
          before ? atomicWrite(target.absolute, before.buf, before.mode) : fs.rm(target.absolute, { force: true }),
        );
      }
    } catch (err) {
      const failed: string[] = [];
      for (const step of undo.reverse()) await step().catch((e) => failed.push(describeError(e)));
      throw new ToolError(
        `Patch failed while writing: ${describeError(err)} ` +
          (failed.length ? `Restoring files also failed (${failed.join("; ")}); check git status.` : "All files were restored."),
      );
    }
  }

  server.registerTool(
    "apply_patch",
    {
      title: "Apply patch",
      description:
        "Edit, add, move and delete several text files in one all-or-nothing call: everything is checked first, and if any part fails no file changes. Best for changes that span files. A hunk must match exactly one place, or the first one after its @@ line." +
        `${config.allowDelete ? "" : " Deleting files is disabled on this server; moving is allowed."}\n\n${FORMAT}`,
      inputSchema: {
        patch: z.string().min(1).describe("The patch, from `*** Begin Patch` to `*** End Patch`."),
        root: z.string().optional().describe("Project root alias that relative paths resolve against."),
        dryRun: z.boolean().default(false).describe("Check the patch and show the diff without writing."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    safeHandler("apply_patch", async ({ patch, root, dryRun }) => {
      const changes: Change[] = [];
      const report: string[] = [];
      const diffs: string[] = [];
      const seen = new Set<string>();
      const claim = async (p: string, mustExist: boolean): Promise<SafePath> => {
        const target = await sandbox.resolveSafePath(p, { root, mustExist, forWrite: true });
        if (!mustExist && target.exists) throw new ToolError(`${target.display} already exists.`);
        if (seen.has(target.absolute)) throw new ToolError(`${target.display} appears more than once; combine its hunks in one section.`);
        seen.add(target.absolute);
        return target;
      };

      try {
        for (const op of parsePatch(patch)) {
          if (op.kind === "add") {
            const target = await claim(op.path, false);
            changes.push({ target, content: op.content });
            report.push(`A ${target.display} (${formatSize(Buffer.byteLength(op.content))})`);
            continue;
          }
          if (op.kind === "delete") {
            if (!config.allowDelete) throw new ToolError("Deleting files is disabled (set MCP_ALLOW_DELETE=true).");
            const target = await claim(op.path, true);
            await readForChange(target, false);
            changes.push({ target, content: undefined });
            report.push(`D ${target.display}`);
            continue;
          }

          const source = await claim(op.path, true);
          const { buf, mode } = await readForChange(source, op.hunks.length > 0);
          let content: string | Buffer = buf;
          let counts = "";
          if (op.hunks.length) {
            const before = buf.toString("utf8");
            content = applyHunks(before, op.hunks, source.display);
            if (Buffer.byteLength(content) > config.maxFileBytes) {
              throw new ToolError(`${source.display} would exceed the ${formatSize(config.maxFileBytes)} limit.`);
            }
            const d = unifiedDiff(before, content, source.relative, { maxLines: 200 });
            counts = ` (+${d.added} -${d.removed})`;
            if (d.diff) diffs.push(d.diff);
          }
          if (op.moveTo) {
            const dest = await claim(op.moveTo, false);
            changes.push({ target: dest, content, mode }, { target: source, content: undefined });
            report.push(`R ${source.display} -> ${dest.display}${counts}`);
          } else {
            changes.push({ target: source, content });
            report.push(`M ${source.display}${counts}`);
          }
        }
      } catch (err) {
        if (err instanceof PatchError) throw new ToolError(`${err.message} Nothing was changed.`);
        throw err;
      }

      if (!dryRun) await commit(changes);
      return textResult([dryRun ? "[dry run] Patch is valid:" : "Patch applied:", ...report, "", ...diffs].join("\n").trimEnd());
    }),
  );
}
