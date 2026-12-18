import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { createMcpServer } from "../src/server.js";
import { makeConfig } from "./helpers.js";

interface TextResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

async function connect(config: Config): Promise<{ client: Client; server: McpServer }> {
  const server = createMcpServer(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tools-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<TextResult> {
  return (await client.callTool({ name, arguments: args })) as TextResult;
}

function textOf(result: TextResult): string {
  const block = result.content.find((entry) => entry.type === "text" && typeof entry.text === "string");
  if (!block?.text) throw new Error(`expected text content, got ${JSON.stringify(result)}`);
  return block.text;
}

describe("file, search, and skill tools", () => {
  let root = "";
  let client: Client;
  let server: McpServer;
  const alias = "proj";

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-tools-"));
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.mkdir(path.join(root, ".agents", "skills", "demo", "references"), { recursive: true });
    await fs.mkdir(path.join(root, ".cursor", "rules"), { recursive: true });

    await fs.writeFile(path.join(root, "hello.txt"), "alpha\nbeta\ngamma\ndelta\n");
    await fs.writeFile(path.join(root, "src", "app.ts"), "export const UNIQUE_NEEDLE_91 = true;\n");
    await fs.writeFile(path.join(root, "single.txt"), "hello world\n");
    await fs.writeFile(path.join(root, "multi.txt"), "one\ntwo\nthree\n");
    await fs.writeFile(path.join(root, "ambiguous.txt"), "foo foo\n");
    await fs.writeFile(path.join(root, "doomed.txt"), "delete me\n");
    await fs.writeFile(path.join(root, "gone.txt"), "also delete me\n");
    await fs.writeFile(
      path.join(root, ".agents", "skills", "demo", "SKILL.md"),
      ["---", "name: demo-skill", "description: A demo skill for tests", "---", "", "Do the demo thing.", ""].join("\n"),
    );
    await fs.writeFile(path.join(root, ".agents", "skills", "demo", "references", "guide.md"), "Follow these steps.\n");
    await fs.writeFile(path.join(root, "AGENTS.md"), "# Agents\n\nProject instructions here.\n");
    await fs.writeFile(
      path.join(root, ".cursor", "rules", "style.md"),
      ["---", "name: style", "description: Style rule", "---", "", "Use spaces.", ""].join("\n"),
    );

    const connected = await connect(makeConfig([{ alias, path: root }]));
    client = connected.client;
    server = connected.server;
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("lists roots", async () => {
    const result = await callTool(client, "list_roots");
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(textOf(result)) as { roots: Array<{ alias: string; path: string; exists: boolean }> };
    expect(body.roots).toEqual([
      expect.objectContaining({ alias, path: await fs.realpath(root), exists: true }),
    ]);
  });

  it("lists a directory", async () => {
    const result = await callTool(client, "list_dir", { path: ".", depth: 2 });
    expect(result.isError).toBeFalsy();
    const body = textOf(result);
    expect(body).toContain("hello.txt");
    expect(body).toContain("src/");
  });

  it("reads a file with an inclusive line range", async () => {
    const result = await callTool(client, "read_file", { path: "hello.txt", startLine: 2, endLine: 3 });
    expect(result.isError).toBeFalsy();
    const body = textOf(result);
    expect(body).toContain("lines 2-3 of 4");
    expect(body).toContain("beta");
    expect(body).toContain("gamma");
    expect(body).not.toContain("alpha");
    expect(body).not.toContain("delta");
  });

  it("writes a file and refuses writes when read-only", async () => {
    const written = await callTool(client, "write_file", {
      path: "out/new.txt",
      content: "hello write\n",
    });
    expect(written.isError).toBeFalsy();
    expect(await fs.readFile(path.join(root, "out", "new.txt"), "utf8")).toBe("hello write\n");

    const readOnly = await connect(makeConfig([{ alias, path: root }], { readOnly: true }));
    try {
      const blocked = await callTool(readOnly.client, "write_file", {
        path: "should-not-exist.txt",
        content: "nope",
      });
      expect(blocked.isError).toBe(true);
      expect(textOf(blocked)).toMatch(/Tool write_file not found/);
      await expect(fs.access(path.join(root, "should-not-exist.txt"))).rejects.toThrow();
      const listed = await readOnly.client.listTools();
      expect(listed.tools.map((tool) => tool.name)).not.toContain("write_file");
      expect(listed.tools.map((tool) => tool.name)).not.toContain("edit_file");
    } finally {
      await readOnly.client.close();
      await readOnly.server.close();
    }
  });

  it("applies a single edit and several edits, and rejects an ambiguous match", async () => {
    const single = await callTool(client, "edit_file", {
      path: "single.txt",
      edits: [{ oldText: "world", newText: "mcp" }],
    });
    expect(single.isError).toBeFalsy();
    expect(textOf(single)).toContain("Edited");
    expect(await fs.readFile(path.join(root, "single.txt"), "utf8")).toBe("hello mcp\n");

    const multi = await callTool(client, "edit_file", {
      path: "multi.txt",
      edits: [
        { oldText: "one", newText: "ONE" },
        { oldText: "three", newText: "THREE" },
      ],
    });
    expect(multi.isError).toBeFalsy();
    expect(await fs.readFile(path.join(root, "multi.txt"), "utf8")).toBe("ONE\ntwo\nTHREE\n");

    const before = await fs.readFile(path.join(root, "ambiguous.txt"), "utf8");
    const ambiguous = await callTool(client, "edit_file", {
      path: "ambiguous.txt",
      edits: [{ oldText: "foo", newText: "bar" }],
    });
    expect(ambiguous.isError).toBe(true);
    expect(textOf(ambiguous)).toMatch(/matches 2 locations/);
    expect(await fs.readFile(path.join(root, "ambiguous.txt"), "utf8")).toBe(before);
  });

  it("blocks delete_file by default and deletes a file when deletion is enabled", async () => {
    const blocked = await callTool(client, "delete_file", { path: "doomed.txt" });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toMatch(/Tool delete_file not found/);
    expect(await fs.readFile(path.join(root, "doomed.txt"), "utf8")).toBe("delete me\n");

    const deleting = await connect(makeConfig([{ alias, path: root }], { allowDelete: true }));
    try {
      const result = await callTool(deleting.client, "delete_file", { path: "gone.txt" });
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain("Deleted");
      await expect(fs.access(path.join(root, "gone.txt"))).rejects.toThrow();
    } finally {
      await deleting.client.close();
      await deleting.server.close();
    }
  });

  it("finds files by glob and searches file contents", async () => {
    const globbed = await callTool(client, "glob_files", { pattern: "*.ts" });
    expect(globbed.isError).toBeFalsy();
    expect(textOf(globbed)).toContain("src/app.ts");

    const grep = await callTool(client, "grep_search", {
      pattern: "UNIQUE_NEEDLE_91",
      literal: true,
      path: "src",
    });
    expect(grep.isError).toBeFalsy();
    const body = textOf(grep);
    expect(body).toContain("UNIQUE_NEEDLE_91");
    expect(body).toMatch(/1 match/);
  });

  it("discovers skills and reads a skill plus a bundled resource", async () => {
    const listed = await callTool(client, "list_project_skills");
    expect(listed.isError).toBeFalsy();
    const body = JSON.parse(textOf(listed)) as { entries: Array<{ name: string; kind: string }> };
    const names = body.entries.map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining(["demo-skill", "AGENTS.md", "style"]));

    const skill = await callTool(client, "read_project_skill", { name: "demo-skill" });
    expect(skill.isError).toBeFalsy();
    const skillText = textOf(skill);
    expect(skillText).toContain("Do the demo thing.");
    expect(skillText).toContain("references/guide.md");

    const resource = await callTool(client, "read_skill_resource", {
      name: "demo-skill",
      resource: "references/guide.md",
    });
    expect(resource.isError).toBeFalsy();
    expect(textOf(resource)).toContain("Follow these steps.");
  });
});
