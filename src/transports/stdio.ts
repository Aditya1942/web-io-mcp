import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { capabilitiesOf } from "../config.js";
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from "../server.js";
import { log } from "../util/logger.js";
import type { UpstreamManager } from "../upstream/manager.js";
import type { BrowserManager } from "../browser/manager.js";

export async function startStdioServer(
  config: Config,
  upstreams?: UpstreamManager,
  browser?: BrowserManager,
): Promise<McpServer> {
  // stdout carries JSON-RPC frames only: route any stray console.log/info to stderr.
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);

  const server = createMcpServer(config, upstreams, browser);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info(`${SERVER_NAME} v${SERVER_VERSION} running on stdio`, {
    roots: config.roots.map((r) => r.alias),
    ...capabilitiesOf(config),
  });
  return server;
}
