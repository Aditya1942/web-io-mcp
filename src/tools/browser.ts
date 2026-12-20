import fs from "node:fs/promises";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BrowserManager } from "../browser/manager.js";
import { ToolError, errorResult, describeError, type ToolContext } from "./common.js";
import { SandboxError } from "../security/sandbox.js";
import { log } from "../util/logger.js";

const FILE_URL = /^\s*(view-source:\s*)?file:/i;

/**
 * Check and rewrite a browser call's arguments before Playwright sees them:
 * - `url`: file: URLs are refused (every network address is allowed; see ADR 0002).
 * - `filename`: where Playwright writes a screenshot, snapshot or log. Must be inside a
 *   root, not sensitive, and is refused in read-only mode. Omit it and the file goes to
 *   a temporary folder.
 * - `paths`: files handed to the page (uploads, drops). Must exist inside a root and not
 *   be sensitive.
 */
export async function checkBrowserArgs(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const out = { ...args };
  if (typeof out.url === "string" && FILE_URL.test(out.url)) {
    throw new ToolError("file: URLs are blocked. Read local files with read_file instead.");
  }
  if (typeof out.filename === "string" && out.filename.trim()) {
    if (ctx.config.readOnly) {
      throw new ToolError("The server is read-only: omit filename and the output stays in a temporary folder.");
    }
    out.filename = (await ctx.sandbox.resolveSafePath(out.filename, { forWrite: true })).absolute;
  }
  if (Array.isArray(out.paths)) {
    const resolved = await ctx.sandbox.resolveMany(
      out.paths.map((p) => {
        if (typeof p !== "string") throw new ToolError("paths must be strings.");
        return p;
      }),
      { mustExist: true },
    );
    out.paths = resolved.map((p) => p.absolute);
  }
  return out;
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

/**
 * Playwright returns the screenshot image only when no filename is given. The AI needs
 * to see the page either way, so attach the saved file when Playwright left it out.
 */
async function withInlineScreenshot(result: CallToolResult, args: Record<string, unknown>): Promise<CallToolResult> {
  if (result.isError || typeof args.filename !== "string" || result.content.some((c) => c.type === "image")) {
    return result;
  }
  const mimeType =
    typeof args.type === "string" ? `image/${args.type}` : IMAGE_TYPES[path.extname(args.filename).toLowerCase()];
  try {
    const data = await fs.readFile(args.filename);
    return { ...result, content: [...result.content, { type: "image", data: data.toString("base64"), mimeType: mimeType ?? "image/png" }] };
  } catch (err) {
    log.debug(`screenshot ${args.filename} could not be attached: ${(err as Error).message}`);
    return result;
  }
}

/** Expose the Shared Browser's Playwright tools under their own `browser_*` names. */
export function registerBrowserTools(ctx: ToolContext, browser: BrowserManager): void {
  for (const tool of browser.tools()) {
    ctx.server.registerTool(
      tool.name,
      {
        ...(tool.title ? { title: tool.title } : {}),
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      },
      async (args: unknown, extra) => {
        const started = Date.now();
        try {
          const checked = await checkBrowserArgs(ctx, (args ?? {}) as Record<string, unknown>);
          let result = await browser.call(tool.upstreamTool, checked, extra.signal);
          if (tool.name === "browser_take_screenshot") result = await withInlineScreenshot(result, checked);
          log.debug(`tool ${tool.name} ok`, { ms: Date.now() - started });
          return result;
        } catch (err) {
          const known = err instanceof ToolError || err instanceof SandboxError;
          if (!known) log.warn(`tool ${tool.name} failed`, { error: (err as Error)?.message ?? String(err) });
          return errorResult(describeError(err));
        }
      },
    );
  }
}
