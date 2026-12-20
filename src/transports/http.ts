import type { Server as HttpServer, IncomingMessage } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  hostHeaderValidation,
  localhostHostValidation,
} from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { capabilitiesOf, type Config } from "../config.js";
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from "../server.js";
import { createOAuth } from "../security/oauth.js";
import { verifyBearerAuth } from "../security/sandbox.js";
import { log } from "../util/logger.js";
import type { UpstreamManager } from "../upstream/manager.js";
import type { BrowserManager } from "../browser/manager.js";

/** Below Cloudflare's 100 MB request cap, with room for JSON escaping of large writes. */
const MAX_BODY_MB = 64;
const SSE_KEEPALIVE_MS = 10_000;

const LOCALHOST_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function jsonRpcError(res: Response, status: number, code: number, message: string): void {
  if (res.headersSent) return;
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

/**
 * Some MCP clients send `Accept: application/json` only. The SDK transport requires
 * both JSON and SSE to be acceptable on POST, so widen the header to avoid a 406.
 * Such clients still get plain JSON; see the /mcp handler.
 */
function normalizeAcceptHeader(req: IncomingMessage): void {
  const accept = String(req.headers.accept ?? "");
  const needsJson = !accept.includes("application/json") && !accept.includes("*/*");
  const needsSse = !accept.includes("text/event-stream");
  if (!needsJson && !needsSse) return;
  const parts = accept ? [accept] : [];
  if (needsJson || accept.includes("*/*")) parts.push("application/json");
  if (needsSse) parts.push("text/event-stream");
  const value = parts.join(", ");
  req.headers.accept = value;
  const raw = req.rawHeaders;
  const idx = raw.findIndex((h, i) => i % 2 === 0 && h.toLowerCase() === "accept");
  if (idx >= 0) raw[idx + 1] = value;
  else raw.push("Accept", value);
}

export function createHttpApp(config: Config, upstreams?: UpstreamManager, browser?: BrowserManager): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // The tunnel connects from loopback; trusting only that hop gives rate limits the real client IP.
  app.set("trust proxy", "loopback");

  // ---- request log (never logs headers/tokens) -----------------------------
  app.use((req, res, next) => {
    const started = Date.now();
    res.on("finish", () => {
      log.debug(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - started}ms`);
    });
    next();
  });

  // ---- CORS ----------------------------------------------------------------
  const corsOrigin = process.env.MCP_CORS_ORIGIN?.trim() || "*";
  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", corsOrigin);
    if (corsOrigin !== "*") res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-API-Key, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, Accept",
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate");
    res.setHeader("Access-Control-Max-Age", "86400");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // ---- DNS-rebinding protection --------------------------------------------
  // With an explicit allowlist, always enforce it. Without auth on a loopback bind,
  // enforce localhost Host headers (a browser on a rebinding domain could otherwise
  // reach the unauthenticated server). With bearer auth, tunnels/proxies that
  // forward a public Host header keep working.
  if (config.allowedHosts.length) {
    app.use(hostHeaderValidation(config.allowedHosts));
  } else if (config.noAuth && LOCALHOST_HOSTS.has(config.host)) {
    app.use(localhostHostValidation());
  }

  // ---- health (unauthenticated, path/token free) ---------------------------
  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      name: SERVER_NAME,
      version: SERVER_VERSION,
      transport: "streamable-http",
      rootsCount: config.roots.length,
      capabilities: capabilitiesOf(config),
    });
  });

  // ---- auth for /mcp -------------------------------------------------------
  const oauth =
    config.publicUrl && config.authToken
      ? createOAuth({
          publicUrl: config.publicUrl,
          ownerToken: config.authToken,
          storePath: config.oauthStorePath,
          redirectHosts: config.oauthRedirectHosts,
        })
      : undefined;
  if (oauth) app.use(oauth.router);

  const requireAuth = async (req: Request, res: Response, next: NextFunction) => {
    if (config.noAuth) return next();
    if (verifyBearerAuth(req, config.authToken)) return next();
    let challenge = 'Bearer realm="web-io-mcp"';
    if (oauth) {
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization?.trim() ?? "")?.[1];
      if (token) {
        const valid = await oauth.provider.verifyAccessToken(token).then(
          () => true,
          () => false,
        );
        if (valid) return next();
        challenge += ', error="invalid_token"';
      }
      challenge += `, resource_metadata="${oauth.resourceMetadataUrl}"`;
    }
    res.setHeader("WWW-Authenticate", challenge);
    jsonRpcError(res, 401, -32001, "Unauthorized: provide Authorization: Bearer <token> or X-API-Key.");
  };

  const jsonBody = express.json({ limit: `${MAX_BODY_MB}mb`, type: ["application/json", "application/*+json"] });

  // ---- MCP endpoint (stateless Streamable HTTP) ----------------------------
  // Every POST gets a fresh server + transport, so there is no session state to go
  // stale: clients that reconnect, restart, or replay an old Mcp-Session-Id header
  // are served normally instead of receiving "Session not found" 404s.
  app.post("/mcp", requireAuth, jsonBody, async (req: Request, res: Response) => {
    // Tool calls stream when the client allows it: headers go out at once and keepalives
    // follow, so proxies and clients never see a silent connection while a tool works.
    const stream = req.body?.method === "tools/call" && String(req.headers.accept ?? "").includes("text/event-stream");
    normalizeAcceptHeader(req);
    const server = createMcpServer(config, upstreams, browser);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: !stream,
      keepAliveMs: SSE_KEEPALIVE_MS,
    });
    res.on("close", () => {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log.error("MCP request failed", { error: (err as Error)?.stack ?? String(err) });
      jsonRpcError(res, 500, -32603, "Internal server error");
    }
  });

  // Stateless mode offers no standalone SSE stream and no sessions to terminate.
  // 405 (per the Streamable HTTP spec) tells clients to just keep using POST.
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.setHeader("Allow", "POST, OPTIONS");
    jsonRpcError(res, 405, -32000, "Method not allowed: this server is stateless; use POST /mcp.");
  };
  app.get("/mcp", requireAuth, methodNotAllowed);
  app.delete("/mcp", requireAuth, methodNotAllowed);

  // ---- fallbacks -----------------------------------------------------------
  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as { type?: string; status?: number; message?: string };
    if (e?.type === "entity.too.large") return jsonRpcError(res, 413, -32600, `Request body exceeds ${MAX_BODY_MB} MB limit.`);
    if (e?.type === "entity.parse.failed") return jsonRpcError(res, 400, -32700, "Parse error: invalid JSON.");
    log.error("Unhandled HTTP error", { error: e?.message ?? String(err) });
    jsonRpcError(res, e?.status && e.status >= 400 && e.status < 600 ? e.status : 500, -32603, "Internal server error");
  });

  return app;
}

export async function startHttpServer(
  config: Config,
  upstreams?: UpstreamManager,
  browser?: BrowserManager,
): Promise<HttpServer> {
  const app = createHttpApp(config, upstreams, browser);
  return new Promise((resolve, reject) => {
    const httpServer = app.listen(config.port, config.host, (err?: Error) => {
      if (err) return reject(err);
      const shownHost = config.host.includes(":") ? `[${config.host}]` : config.host;
      log.info(`${SERVER_NAME} v${SERVER_VERSION} listening on http://${shownHost}:${config.port}/mcp`, {
        roots: config.roots.map((r) => r.alias),
        auth: config.noAuth ? "disabled" : config.publicUrl ? "bearer+oauth" : "bearer",
        ...capabilitiesOf(config),
      });
      if (config.noAuth) log.warn("Authentication is DISABLED (--no-auth). Do not expose this server beyond localhost.");
      if (!LOCALHOST_HOSTS.has(config.host)) {
        log.warn(`Bound to non-loopback interface ${config.host}; make sure MCP_AUTH_TOKEN is strong.`);
      }
      resolve(httpServer);
    });
    httpServer.on("error", reject);
    // cloudflared reuses idle connections for 90s; closing first would fail its next request.
    httpServer.keepAliveTimeout = 120_000;
    httpServer.headersTimeout = 125_000;
  });
}
