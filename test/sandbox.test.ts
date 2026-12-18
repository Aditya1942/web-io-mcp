import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox, SandboxError, isInside, verifyBearerAuth } from "../src/security/sandbox.js";
import { makeConfig } from "./helpers.js";

function requestWith(headers: IncomingMessage["headers"]): IncomingMessage {
  return { headers } as IncomingMessage;
}

describe("isInside", () => {
  it("rejects a sibling whose path is a string prefix of the parent", () => {
    expect(isInside("/tmp/root2", "/tmp/root", false)).toBe(false);
    expect(isInside("/tmp/root2/evil.txt", "/tmp/root", true)).toBe(false);
    expect(isInside("/tmp/root", "/tmp/root", false)).toBe(false);
    expect(isInside("/tmp/root", "/tmp/root", true)).toBe(true);
    expect(isInside("/tmp/root/src/a.txt", "/tmp/root", false)).toBe(true);
  });
});

describe("Sandbox path checks", () => {
  let base = "";
  let root = "";
  let root2 = "";
  let outside = "";
  let sandbox: Sandbox;

  beforeAll(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-sandbox-"));
    root = path.join(base, "root");
    root2 = path.join(base, "root2");
    outside = path.join(base, "outside");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.mkdir(path.join(root, "nested"), { recursive: true });
    await fs.mkdir(root2, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(root, "src", "hello.txt"), "hello\n");
    await fs.writeFile(path.join(root, "nested", "ok.txt"), "ok\n");
    await fs.writeFile(path.join(root, ".env"), "SECRET=1\n");
    await fs.writeFile(path.join(root, ".env.local"), "LOCAL=1\n");
    await fs.writeFile(path.join(root, "server.pem"), "-----BEGIN-----\n");
    await fs.writeFile(path.join(root2, "evil.txt"), "nope\n");
    await fs.writeFile(path.join(outside, "secret.txt"), "outside\n");
    await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "leak-file"));
    await fs.symlink(outside, path.join(root, "leak-dir"));

    sandbox = new Sandbox(makeConfig([{ alias: "app", path: root }]));
  });

  afterAll(async () => {
    if (base) await fs.rm(base, { recursive: true, force: true });
  });

  it("resolves relative and absolute paths inside the root", async () => {
    const relative = await sandbox.resolveSafePath("src/hello.txt");
    expect(relative.relative).toBe("src/hello.txt");
    expect(relative.display).toBe("app:src/hello.txt");
    expect(relative.exists).toBe(true);
    expect(relative.root.alias).toBe("app");

    const absolute = await sandbox.resolveSafePath(path.join(root, "src", "hello.txt"));
    expect(absolute.absolute).toBe(relative.absolute);

    const stayedInside = await sandbox.resolveSafePath("src/../nested/ok.txt");
    expect(stayedInside.relative).toBe("nested/ok.txt");
  });

  it("resolves projectAlias:relative/path", async () => {
    const both = new Sandbox(
      makeConfig([
        { alias: "app", path: root },
        { alias: "other", path: root2 },
      ]),
    );

    const fromAlias = await both.resolveSafePath("app:src/hello.txt");
    expect(fromAlias.root.alias).toBe("app");
    expect(fromAlias.relative).toBe("src/hello.txt");

    const other = await both.resolveSafePath("other:evil.txt");
    expect(other.root.alias).toBe("other");
    expect(other.relative).toBe("evil.txt");

    await expect(both.resolveSafePath("missing:src/hello.txt")).rejects.toThrow(/Unknown project alias/);
  });

  it("blocks ../ traversal out of the root", async () => {
    await expect(sandbox.resolveSafePath("../outside/secret.txt")).rejects.toThrow(SandboxError);
    await expect(sandbox.resolveSafePath("../root2/evil.txt")).rejects.toThrow(/outside the allowed roots/);
    await expect(sandbox.resolveSafePath("app:../root2/evil.txt")).rejects.toThrow(/outside the allowed roots/);
  });

  it("blocks a sibling directory that shares the root path as a prefix", async () => {
    await expect(sandbox.resolveSafePath(path.join(root2, "evil.txt"))).rejects.toThrow(/outside the allowed roots/);
    await expect(sandbox.resolveSafePath(path.join(root, "..", "root2", "evil.txt"))).rejects.toThrow(
      /outside the allowed roots/,
    );
  });

  it("blocks symlinks that resolve outside the root", async () => {
    await expect(sandbox.resolveSafePath("leak-file")).rejects.toThrow(/symlink/);
    await expect(sandbox.resolveSafePath("leak-dir/secret.txt")).rejects.toThrow(/symlink/);
  });

  it("blocks sensitive files (.env and *.pem)", async () => {
    await expect(sandbox.resolveSafePath(".env")).rejects.toThrow(/sensitive-file/);
    await expect(sandbox.resolveSafePath(".env.local")).rejects.toThrow(/sensitive-file/);
    await expect(sandbox.resolveSafePath("server.pem")).rejects.toThrow(/sensitive-file/);
    const allowed = await sandbox.resolveSafePath("src/hello.txt");
    expect(allowed.relative).toBe("src/hello.txt");
  });
});

describe("verifyBearerAuth", () => {
  const token = "abcdefghijklmnopqrstuvwxyz012345";

  it("accepts a matching Bearer token and x-api-key", () => {
    expect(verifyBearerAuth(requestWith({ authorization: `Bearer ${token}` }), token)).toBe(true);
    expect(verifyBearerAuth(requestWith({ authorization: `bearer ${token}` }), token)).toBe(true);
    expect(verifyBearerAuth(requestWith({ "x-api-key": token }), token)).toBe(true);
    expect(verifyBearerAuth(requestWith({ "x-api-key": [token] }), token)).toBe(true);
  });

  it("rejects a missing token, a wrong token, and a server with no expected token", () => {
    expect(verifyBearerAuth(requestWith({}), token)).toBe(false);
    expect(verifyBearerAuth(requestWith({ authorization: "Bearer wrong-token-value-here" }), token)).toBe(false);
    expect(verifyBearerAuth(requestWith({ authorization: `Bearer ${token.slice(0, -1)}` }), token)).toBe(false);
    expect(verifyBearerAuth(requestWith({ authorization: `Bearer ${token}` }), undefined)).toBe(false);
    expect(verifyBearerAuth(requestWith({ authorization: "Bearer" }), token)).toBe(false);
  });
});
