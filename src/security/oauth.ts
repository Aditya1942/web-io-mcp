import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { log } from "../util/logger.js";
import { safeTokenEqual } from "./sandbox.js";

/**
 * Single-user OAuth 2.1 authorization server for web clients that cannot send a fixed
 * bearer token (Gemini, ChatGPT). The owner approves each connection by entering
 * MCP_AUTH_TOKEN on the consent page. Tokens are stored only as HMACs keyed with
 * MCP_AUTH_TOKEN, so changing that token disconnects every client.
 */

const SCOPE = "mcp";
const CODE_TTL_MS = 5 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 90 * 24 * 60 * 60;
const MAX_CLIENTS = 100;
const MAX_PENDING = 500;
const MAX_ATTEMPTS = 5;

/**
 * Anyone can register a client, so authorization codes only ever go to these hosts.
 * Otherwise a link to this server's genuine consent page could leak a code elsewhere.
 */
export const DEFAULT_REDIRECT_HOSTS = [
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
  "claude.ai",
  "claude.com",
  "chatgpt.com",
];

export interface OAuthOptions {
  /** Public origin, such as https://mcp.example.com */
  publicUrl: URL;
  ownerToken: string;
  storePath: string;
  redirectHosts: string[];
}

interface TokenRecord {
  kind: "access" | "refresh";
  clientId: string;
  /** Shared by every token that came from one approval. */
  grant: string;
  expiresAt: number;
}

interface StoreData {
  clients: Record<string, OAuthClientInformationFull>;
  tokens: Record<string, TokenRecord>;
}

interface PendingRequest {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expires: number;
  attempts: number;
}

interface CodeRecord {
  clientId: string;
  params: AuthorizationParams;
  expires: number;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const randomToken = () => crypto.randomBytes(32).toString("base64url");
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export class OwnerOAuthProvider implements OAuthServerProvider {
  readonly resourceUrl: URL;
  private readonly data: StoreData;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly codes = new Map<string, CodeRecord>();

  constructor(private readonly options: OAuthOptions) {
    this.resourceUrl = new URL("/mcp", options.publicUrl);
    this.data = this.load();
  }

  readonly clientsStore = {
    getClient: (id: string): OAuthClientInformationFull | undefined =>
      Object.hasOwn(this.data.clients, id) ? this.data.clients[id] : undefined,

    registerClient: (
      metadata: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
    ): OAuthClientInformationFull => {
      // The SDK has already added client_id; its type just doesn't say so.
      const client = metadata as OAuthClientInformationFull;
      const refused = client.redirect_uris.filter((uri) => !this.redirectAllowed(uri));
      if (refused.length || client.redirect_uris.length === 0) {
        log.warn("OAuth client registration refused: redirect host not allowed", { redirectUris: refused });
        throw new InvalidClientMetadataError("redirect_uris must be https URLs on an allowed host");
      }
      // RFC 7591: omitting the method means the client uses its secret.
      client.token_endpoint_auth_method ??= "client_secret_basic";
      this.evictUnusedClients();
      this.data.clients[client.client_id] = client;
      this.save();
      log.info("OAuth client registered", { name: client.client_name, redirectUris: client.redirect_uris });
      return client;
    },
  };

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    const now = Date.now();
    for (const [id, p] of this.pending) if (p.expires < now) this.pending.delete(id);
    if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
    const id = randomToken();
    const request = { client, params, expires: now + PENDING_TTL_MS, attempts: 0 };
    this.pending.set(id, request);
    this.renderConsent(res, 200, id, request);
  }

  /** Handles the consent form. */
  approve(req: Request, res: Response): void {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = typeof body.request === "string" ? body.request : "";
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const request = this.pending.get(id);
    if (!request || request.expires < Date.now()) {
      this.pending.delete(id);
      this.renderPage(res, 400, "<h1>Request expired</h1><p>Start the connection again from your AI app.</p>");
      return;
    }
    const target = new URL(request.params.redirectUri);
    if (request.params.state !== undefined) target.searchParams.set("state", request.params.state);

    if (body.action === "deny") {
      this.pending.delete(id);
      target.searchParams.set("error", "access_denied");
      res.redirect(303, target.href);
      return;
    }
    if (!safeTokenEqual(token, this.options.ownerToken)) {
      request.attempts++;
      log.warn("OAuth approval refused: wrong token", { client: request.client.client_name });
      if (request.attempts >= MAX_ATTEMPTS) {
        this.pending.delete(id);
        this.renderPage(res, 403, "<h1>Too many attempts</h1><p>Start the connection again from your AI app.</p>");
        return;
      }
      this.renderConsent(res, 401, id, request, "That token is not correct.");
      return;
    }

    this.pending.delete(id);
    const now = Date.now();
    for (const [code, c] of this.codes) if (c.expires < now) this.codes.delete(code);
    const code = randomToken();
    this.codes.set(code, {
      clientId: request.client.client_id,
      params: request.params,
      expires: now + CODE_TTL_MS,
    });
    target.searchParams.set("code", code);
    log.info("OAuth connection approved", { client: request.client.client_name });
    res.redirect(303, target.href);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.lookupCode(client, code).params.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const record = this.lookupCode(client, code);
    this.codes.delete(code);
    if (redirectUri !== undefined && redirectUri !== record.params.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    this.checkResource(resource);
    const grant = crypto.randomUUID();
    const refreshToken = this.issue("refresh", client.client_id, grant, REFRESH_TTL_S);
    const accessToken = this.issue("access", client.client_id, grant, ACCESS_TTL_S);
    this.save();
    return this.tokenResponse(accessToken, refreshToken);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const record = this.lookupToken(refreshToken, "refresh");
    if (!record || record.clientId !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
    this.checkResource(resource);
    // Google requires the same refresh token back with a later expiry, not a rotated one.
    record.expiresAt = nowSeconds() + REFRESH_TTL_S;
    const accessToken = this.issue("access", client.client_id, record.grant, ACCESS_TTL_S);
    this.save();
    return this.tokenResponse(accessToken, refreshToken);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = this.lookupToken(token, "access");
    if (!record) throw new InvalidTokenError("Invalid or expired access token");
    return {
      token,
      clientId: record.clientId,
      scopes: [SCOPE],
      expiresAt: record.expiresAt,
      resource: this.resourceUrl,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const record = this.data.tokens[this.digest(request.token)];
    if (!record || record.clientId !== client.client_id) return;
    for (const [key, t] of Object.entries(this.data.tokens)) {
      if (t.grant === record.grant) delete this.data.tokens[key];
    }
    this.save();
  }

  // ---- internals -----------------------------------------------------------

  private redirectAllowed(uri: string): boolean {
    const url = new URL(uri);
    return url.protocol === "https:" && !url.username && this.options.redirectHosts.includes(url.host);
  }

  private checkResource(resource: URL | undefined): void {
    if (!resource) return;
    const strip = (u: URL) => u.href.replace(/#.*$/, "").replace(/\/$/, "");
    const requested = strip(resource);
    // Some clients name the origin rather than the /mcp endpoint; both are this server.
    if (requested !== strip(this.resourceUrl) && requested !== strip(this.options.publicUrl)) {
      throw new InvalidTargetError(`Unknown resource; expected ${this.resourceUrl.href}`);
    }
  }

  private lookupCode(client: OAuthClientInformationFull, code: string): CodeRecord {
    const record = this.codes.get(code);
    if (!record || record.clientId !== client.client_id || record.expires < Date.now()) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return record;
  }

  private digest(token: string): string {
    return crypto.createHmac("sha256", this.options.ownerToken).update(token).digest("hex");
  }

  private lookupToken(token: string, kind: TokenRecord["kind"]): TokenRecord | undefined {
    const record = this.data.tokens[this.digest(token)];
    return record && record.kind === kind && record.expiresAt > nowSeconds() ? record : undefined;
  }

  private issue(kind: TokenRecord["kind"], clientId: string, grant: string, ttl: number): string {
    const token = randomToken();
    this.data.tokens[this.digest(token)] = { kind, clientId, grant, expiresAt: nowSeconds() + ttl };
    return token;
  }

  private tokenResponse(accessToken: string, refreshToken: string): OAuthTokens {
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: refreshToken,
      scope: SCOPE,
    };
  }

  /** Registration is open, so drop the oldest clients that were never approved. */
  private evictUnusedClients(): void {
    const inUse = new Set(Object.values(this.data.tokens).map((t) => t.clientId));
    const unused = Object.keys(this.data.clients).filter((id) => !inUse.has(id));
    while (unused.length >= MAX_CLIENTS) delete this.data.clients[unused.shift()!];
  }

  private load(): StoreData {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.options.storePath, "utf8")) as Partial<StoreData>;
      return { clients: parsed.clients ?? {}, tokens: parsed.tokens ?? {} };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log.warn("OAuth store is unreadable; starting empty, so clients must reconnect", {
          path: this.options.storePath,
        });
      }
      return { clients: {}, tokens: {} };
    }
  }

  private save(): void {
    const now = nowSeconds();
    for (const [key, t] of Object.entries(this.data.tokens)) {
      if (t.expiresAt <= now) delete this.data.tokens[key];
    }
    fs.mkdirSync(path.dirname(this.options.storePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.options.storePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.options.storePath);
  }

  private renderConsent(res: Response, status: number, id: string, request: PendingRequest, error?: string): void {
    const name = escapeHtml(request.client.client_name?.slice(0, 80) || "An app");
    const host = escapeHtml(new URL(request.params.redirectUri).host);
    this.renderPage(
      res,
      status,
      `<h1>Connect to your local code?</h1>
<p><strong>${name}</strong> is asking to use the coding tools on this computer. It will return to <strong>${host}</strong>.</p>
<p>Continue only if you started this connection yourself just now.</p>
<form method="post" action="/oauth/approve">
<input type="hidden" name="request" value="${id}">
<label for="token">Your MCP_AUTH_TOKEN</label>
<input id="token" name="token" type="password" autocomplete="current-password" autofocus>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
<div class="actions"><button name="action" value="approve">Connect</button>
<button name="action" value="deny" class="secondary">Cancel</button></div>
</form>`,
    );
  }

  private renderPage(res: Response, status: number, body: string): void {
    // No form-action directive: browsers apply it to the redirect back to the client too.
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    res.status(status).type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect local-coding-mcp</title><style>
:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1rem}
h1{font-size:1.4rem}label{display:block;margin-bottom:.25rem}
input[type=password]{box-sizing:border-box;width:100%;font:inherit;padding:.6rem}
.actions{display:flex;gap:.5rem;margin-top:1rem}button{font:inherit;padding:.5rem 1.2rem}
.error{color:light-dark(#b00020,#ff8a8a)}
</style></head><body>${body}</body></html>`);
  }
}

/** HTTP Basic client credentials -> form fields, the only style the SDK handler reads. */
function basicAuthToBody(req: Request, _res: Response, next: NextFunction): void {
  const match = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? "");
  if (match) {
    const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon > 0) {
      try {
        const formDecode = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));
        req.body = {
          ...(req.body as object | undefined),
          client_id: formDecode(decoded.slice(0, colon)),
          client_secret: formDecode(decoded.slice(colon + 1)),
        };
      } catch {
        // Malformed escapes: leave the body alone and let client authentication fail.
      }
    }
  }
  next();
}

export function createOAuth(options: OAuthOptions): {
  provider: OwnerOAuthProvider;
  router: Router;
  resourceMetadataUrl: string;
} {
  const provider = new OwnerOAuthProvider(options);
  const router = express.Router();
  const form = express.urlencoded({ extended: false, limit: "16kb" });
  const scopesSupported = [SCOPE];

  const metadata = {
    ...createOAuthMetadata({ provider, issuerUrl: options.publicUrl, scopesSupported }),
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    revocation_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
  };
  // Served before the SDK router, whose metadata omits client_secret_basic. Clients differ
  // on whether they append the /mcp path, so answer both forms.
  router.get(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"], (_req, res) => {
    res.json(metadata);
  });
  const resourceMetadata = {
    resource: provider.resourceUrl.href,
    authorization_servers: [metadata.issuer],
    scopes_supported: scopesSupported,
    resource_name: "local-coding-mcp",
  };
  router.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) => {
    res.json(resourceMetadata);
  });

  router.post("/oauth/approve", form, (req, res) => provider.approve(req, res));
  router.use(["/token", "/revoke"], form, basicAuthToBody);
  router.use(
    mcpAuthRouter({
      provider,
      issuerUrl: options.publicUrl,
      resourceServerUrl: provider.resourceUrl,
      scopesSupported,
      // Unused clients are evicted, so secrets need no expiry that would break a live connection.
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );

  return { provider, router, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(provider.resourceUrl) };
}
