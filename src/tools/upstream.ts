import { z } from "zod";
import type { UpstreamManager } from "../upstream/manager.js";
import { READ_ONLY_ANNOTATIONS, errorResult, jsonResult, safeHandler, type ToolContext } from "./common.js";
import { log } from "../util/logger.js";

/**
 * Re-expose tools of project MCP servers (from `.mcp.json`) as `<server>__<tool>`,
 * so a client that reaches only this server can still call them.
 */
export function registerUpstreamTools(ctx: ToolContext, upstreams: UpstreamManager): void {
  const { server } = ctx;

  for (const tool of upstreams.tools()) {
    server.registerTool(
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
          const result = await upstreams.call(tool, (args ?? {}) as Record<string, unknown>, extra.signal);
          log.debug(`tool ${tool.name} ok`, { ms: Date.now() - started });
          return result;
        } catch (err) {
          log.warn(`tool ${tool.name} failed`, { error: (err as Error)?.message ?? String(err) });
          return errorResult(`${tool.upstream}: ${(err as Error)?.message ?? String(err)}`);
        }
      },
    );
  }

  server.registerTool(
    "upstream_servers",
    {
      title: "Project MCP servers",
      description:
        "Status of the project MCP servers proxied here (from .mcp.json): connection, tools, last error. " +
        "Pass reconnect with a server name, or \"all\", to restart it, e.g. after its credentials changed. " +
        "New or changed tools appear on the client's next tool listing.",
      inputSchema: {
        reconnect: z.string().optional().describe('Server name to reconnect, or "all".'),
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, readOnlyHint: false, idempotentHint: true },
    },
    safeHandler("upstream_servers", async ({ reconnect }: { reconnect?: string }) => {
      if (reconnect) {
        try {
          await upstreams.reconnect(reconnect === "all" ? undefined : reconnect);
        } catch (err) {
          return errorResult((err as Error).message);
        }
      }
      return jsonResult({ servers: upstreams.status(), configErrors: upstreams.configErrors });
    }),
  );
}
