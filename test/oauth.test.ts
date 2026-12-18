import crypto from "node:crypto";
import fs from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHttpServer } from "../src/transports/http.js";
import { makeConfig } from "./helpers.js";

const TOKEN = "oauth-test-token-0123456789abcdef";
const REDIRECT = "https://oauth-redirect.googleusercontent.com/r/gemini-project";
const PUBLIC = "https://mcp.example.com";
const verifier = crypto.randomBytes(32).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

interface Client {
  client_id: string;
  client_secret?: string;
}
interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

describe("OAuth", () => {
  let dir = "";
  let server: HttpServer;
  let base = "";

  async function start(authToken = TOKEN): Promise<void> {
    server = await startHttpServer(
      makeConfig([{ alias: "proj", path: path.join(dir, "root") }], {
        transport: "http",
        authToken,
        publicUrl: new URL(PUBLIC),
        oauthStorePath: path.join(dir, "state", "oauth.json"),
      }),
    );
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }
  const stop = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "local-coding-mcp-oauth-"));
    await fs.mkdir(path.join(dir, "root"));
    await start();
  });
  afterEach(async () => {
    await stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const register = (metadata: object = {}) =>
    fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Gemini <b>", redirect_uris: [REDIRECT], ...metadata }),
    });
  const authorize = (client: Client, extra: Record<string, string> = {}) =>
    fetch(
      `${base}/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "s&1",
        ...extra,
      })}`,
      { redirect: "manual" },
    );
  const postForm = (route: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(base + route, { method: "POST", redirect: "manual", headers, body: new URLSearchParams(fields) });
  const requestId = (html: string) => /name="request" value="([^"]+)"/.exec(html)![1]!;
  const basic = (c: Client) => ({
    authorization: `Basic ${Buffer.from(`${c.client_id}:${c.client_secret}`).toString("base64")}`,
  });
  const callMcp = (token: string) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

  async function getCode(client: Client): Promise<string> {
    const page = await (await authorize(client)).text();
    const res = await postForm("/oauth/approve", { request: requestId(page), token: TOKEN, action: "approve" });
    expect(res.status).toBe(303);
    const target = new URL(res.headers.get("location")!);
    expect(target.origin + target.pathname).toBe(REDIRECT);
    expect(target.searchParams.get("state")).toBe("s&1");
    return target.searchParams.get("code")!;
  }
  async function connect(): Promise<{ client: Client; tokens: Tokens }> {
    const client = (await (await register()).json()) as Client;
    const res = await postForm(
      "/token",
      { grant_type: "authorization_code", code: await getCode(client), code_verifier: verifier, redirect_uri: REDIRECT },
      basic(client),
    );
    expect(res.status).toBe(200);
    return { client, tokens: (await res.json()) as Tokens };
  }

  it("publishes discovery metadata and points 401s at it", async () => {
    const meta = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(meta).toMatchObject({
      registration_endpoint: `${PUBLIC}/register`,
      authorization_endpoint: `${PUBLIC}/authorize`,
      token_endpoint: `${PUBLIC}/token`,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
    });
    const resource = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(resource.resource).toBe(`${PUBLIC}/mcp`);
    const denied = await callMcp("nope");
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toContain(
      `resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("connects with Basic credentials, and the fixed bearer token still works", async () => {
    const { tokens } = await connect();
    expect((await callMcp(tokens.access_token)).status).toBe(200);
    expect((await callMcp(tokens.refresh_token)).status).toBe(401);
    expect((await callMcp(TOKEN)).status).toBe(200);
  });

  it("supports body credentials and public clients", async () => {
    for (const method of ["client_secret_post", "none"]) {
      const client = (await (await register({ token_endpoint_auth_method: method })).json()) as Client;
      const res = await postForm("/token", {
        grant_type: "authorization_code",
        code: await getCode(client),
        code_verifier: verifier,
        client_id: client.client_id,
        ...(client.client_secret ? { client_secret: client.client_secret } : {}),
      });
      expect(res.status).toBe(200);
    }
  });

  it("keeps the refresh token on refresh, across a restart", async () => {
    const { client, tokens } = await connect();
    await stop();
    await start();
    expect((await callMcp(tokens.access_token)).status).toBe(200);
    const res = await postForm("/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token }, basic(client));
    const next = (await res.json()) as Tokens;
    expect(next.refresh_token).toBe(tokens.refresh_token);
    expect(next.access_token).not.toBe(tokens.access_token);
    expect((await callMcp(next.access_token)).status).toBe(200);
  });

  it("disconnects clients on revocation and when the owner token changes", async () => {
    const first = await connect();
    const second = await connect();
    await postForm("/revoke", { token: first.tokens.refresh_token }, basic(first.client));
    expect((await callMcp(first.tokens.access_token)).status).toBe(401);
    expect((await callMcp(second.tokens.access_token)).status).toBe(200);
    await stop();
    await start("a-different-token-0123456789");
    expect((await callMcp(second.tokens.access_token)).status).toBe(401);
  });

  it("stores no usable token, in a private file", async () => {
    const { tokens } = await connect();
    const file = path.join(dir, "state", "oauth.json");
    const raw = await fs.readFile(file, "utf8");
    for (const secret of [tokens.access_token, tokens.refresh_token, TOKEN]) expect(raw).not.toContain(secret);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("refuses a wrong owner token and locks the request after five tries", async () => {
    const client = (await (await register()).json()) as Client;
    const page = await (await authorize(client)).text();
    expect(page).not.toContain("<b>");
    const request = requestId(page);
    for (const status of [401, 401, 401, 401, 403]) {
      const res = await postForm("/oauth/approve", { request, token: "wrong", action: "approve" });
      expect(res.status).toBe(status);
      expect(res.headers.get("location")).toBeNull();
    }
    expect((await postForm("/oauth/approve", { request, token: TOKEN, action: "approve" })).status).toBe(400);
  });

  it("refuses unknown redirect hosts, unregistered redirects, and other resources", async () => {
    for (const uri of [
      "https://evil.example/cb",
      "http://claude.ai/cb",
      "https://claude.ai.evil.example/cb",
      "https://claude.ai@evil.example/cb",
    ]) {
      expect((await register({ redirect_uris: [REDIRECT, uri] })).status).toBe(400);
    }
    const client = (await (await register()).json()) as Client;
    expect((await authorize(client, { redirect_uri: "https://claude.ai/other" })).status).toBe(400);
    const wrong = await authorize(client, { resource: "https://other.example/mcp" });
    expect(new URL(wrong.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
    expect((await authorize(client, { resource: `${PUBLIC}/mcp` })).status).toBe(200);
  });

  it("refuses a reused code, a bad verifier, a bad secret, and another client's code", async () => {
    const client = (await (await register()).json()) as Client;
    const other = (await (await register()).json()) as Client;
    const code = await getCode(client);
    const exchange = (c: Client, v = verifier) =>
      postForm("/token", { grant_type: "authorization_code", code, code_verifier: v }, basic(c));
    expect((await exchange(client, "x".repeat(43))).status).toBe(400);
    expect((await exchange({ ...client, client_secret: "bad" })).status).toBe(400);
    expect((await exchange(other)).status).toBe(400);
    expect((await exchange(client)).status).toBe(200);
    expect((await exchange(client)).status).toBe(400);
  });
});
