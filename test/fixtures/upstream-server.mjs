// A tiny stdio MCP server standing in for a project's own MCP server in tests.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fake-upstream", version: "1.0.0" });
server.registerTool(
  "echo",
  {
    description: "Echo the message back.",
    inputSchema: { message: z.string().describe("Text to echo"), times: z.number().int().optional() },
    annotations: { readOnlyHint: true },
  },
  async ({ message, times }) => ({ content: [{ type: "text", text: message.repeat(times ?? 1) }] }),
);
server.registerTool("where", { description: "Report cwd and FAKE_TOKEN." }, async () => ({
  content: [{ type: "text", text: JSON.stringify({ cwd: process.cwd(), token: process.env.FAKE_TOKEN ?? null }) }],
}));
server.registerTool("boom", { description: "Always fails." }, async () => {
  throw new Error("kaboom");
});
await server.connect(new StdioServerTransport());
