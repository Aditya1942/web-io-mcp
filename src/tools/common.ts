import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { Sandbox, SandboxError } from "../security/sandbox.js";
import { log } from "../util/logger.js";

/** Shared dependencies handed to each tool module. */
export interface ToolContext {
  server: McpServer;
  config: Config;
  sandbox: Sandbox;
}

/** An error whose message is safe and useful to show to the model. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export function textResult(text: string, structured?: Record<string, unknown>): CallToolResult {
  const result: CallToolResult = { content: [{ type: "text", text }] };
  if (structured) result.structuredContent = structured;
  return result;
}

export function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

export function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

export function describeError(err: unknown): string {
  if (err instanceof ToolError || err instanceof SandboxError) return err.message;
  const e = err as NodeJS.ErrnoException;
  switch (e?.code) {
    case "ENOENT":
      return "File or directory not found.";
    case "EACCES":
    case "EPERM":
      return "Permission denied by the operating system.";
    case "EISDIR":
      return "Expected a file but found a directory.";
    case "ENOTDIR":
      return "Expected a directory but found a file.";
    case "EEXIST":
      return "Target already exists.";
    default:
      return e?.message ?? String(err);
  }
}

/**
 * Wrap a tool handler so any thrown error becomes a clean `isError` result.
 * Internal error details (stack traces, absolute paths) are logged to stderr only.
 */
export function safeHandler<A>(
  toolName: string,
  fn: (args: A) => Promise<CallToolResult>,
): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    const started = Date.now();
    try {
      const result = await fn(args);
      log.debug(`tool ${toolName} ok`, { ms: Date.now() - started });
      return result;
    } catch (err) {
      const known = err instanceof ToolError || err instanceof SandboxError;
      if (known) log.debug(`tool ${toolName} rejected: ${(err as Error).message}`);
      else log.warn(`tool ${toolName} failed`, { error: (err as Error)?.stack ?? String(err) });
      return errorResult(describeError(err));
    }
  };
}

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
