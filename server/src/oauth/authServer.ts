import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Router, json, urlencoded, type Response } from "express";
import type { AuthInfo, OAuthMetadata, OAuthTokenVerifier } from "@modelcontextprotocol/server";
import type { Config } from "../config.js";
import { nowIso, type DB } from "../db.js";
import { createAccount, findAccountByEmail, getAccount, trackFunnel, type Account } from "../accounts.js";
import { brandFor } from "../partners/partners.js";
import { esc, page } from "../web/page.js";
import { fetchClientMetadata, isUrlClientId } from "./cimd.js";

/**
 * A compact OAuth 2.1 authorization server for the MCP resource server, in
 * the shape Claude connectors expect (MCP authorization spec 2026-07-28):
 *  - discovery via RFC 9728 protected resource metadata + RFC 8414 AS metadata
 *  - Client ID Metadata Documents (preferred) and RFC 7591 DCR (legacy clients)
 *  - authorization code + PKCE S256 only, public clients, no implicit grant
 *  - RFC 8707 resource indicators: tokens are audience-bound to this MCP URL
 *  - RFC 9207 `iss` on the authorization response
 *  - short-lived access tokens, rotating refresh tokens, hashed at rest
 *
 * In production you'd usually delegate this to an IdP (Auth0, Cognito, WorkOS,
 * Stytch). Keeping it in-repo makes every step of the flow visible and testable.
 */
export const SCOPES = ["wattle:tools"] as const;
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 86_400;
const CODE_TTL = 120;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const b64url = (buf: Buffer) => buf.toString("base64url");
const token = (prefix: string) => `${prefix}_${b64url(randomBytes(32))}`;

export function oauthMetadata(cfg: Config): OAuthMetadata {
  return {
    issuer: cfg.publicUrl,
    authorization_endpoint: `${cfg.publicUrl}/oauth/authorize`,
    token_endpoint: `${cfg.publicUrl}/oauth/token`,
    registration_endpoint: `${cfg.publicUrl}/oauth/register`,
    revocation_endpoint: `${cfg.publicUrl}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...SCOPES, "offline_access"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  } as OAuthMetadata;
}

interface ClientRow { client_id: string; client_name: string | null; redirect_uris: string; registration: string }

/** Exact match, except loopback redirects may use any port (OAuth 2.1 §8.4.2 / RFC 8252). */
export function redirectAllowed(registered: string[], candidate: string): boolean {
  if (registered.includes(candidate)) return true;
  try {
    const c = new URL(candidate);
    if (!["127.0.0.1", "[::1]", "localhost"].includes(c.hostname)) return false;
    return registered.some((r) => {
      const u = new URL(r);
      return u.hostname === c.hostname && u.protocol === c.protocol && u.pathname === c.pathname;
    });
  } catch {
    return false;
  }
}

/** Which acquisition channel a connection came through, for the funnel. */
function channelForClient(client: ClientRow, redirectUri: string): Account["channel"] {
  const host = (() => { try { return new URL(redirectUri).hostname; } catch { return ""; } })();
  if (/claude\.(ai|com)$/.test(host) || /claude/i.test(client.client_name ?? "")) return "marketplace";
  return "direct";
}

export class WattleTokenVerifier implements OAuthTokenVerifier {
  constructor(private db: DB) {}
  async verifyAccessToken(raw: string): Promise<AuthInfo> {
    const row = this.db
      .prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'access' AND revoked = 0")
      .get(sha256(raw)) as { client_id: string; account_id: string; scope: string; resource: string; expires_at: number } | undefined;
    if (!row) {
      const { OAuthError, OAuthErrorCode } = await import("@modelcontextprotocol/server");
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Unknown or revoked access token");
    }
    return {
      token: raw,
      clientId: row.client_id,
      scopes: row.scope.split(" ").filter(Boolean),
      expiresAt: row.expires_at,
      resource: new URL(row.resource),
      extra: { accountId: row.account_id },
    };
  }
}

export function authServerRouter(cfg: Config, db: DB): Router {
  const r = Router();
  const form = urlencoded({ extended: false });

  const oauthError = (res: Response, status: number, error: string, description: string) =>
    res.status(status).set("Cache-Control", "no-store").json({ error, error_description: description });

  async function resolveClient(clientId: string): Promise<ClientRow | undefined> {
    if (isUrlClientId(clientId)) {
      const cached = db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as ClientRow | undefined;
      if (cached) return cached;
      const doc = await fetchClientMetadata(clientId, { allowInsecureLocalhost: cfg.allowInsecureCimd });
      db.prepare("INSERT OR REPLACE INTO oauth_clients (client_id, client_name, redirect_uris, registration, created_at) VALUES (?, ?, ?, 'cimd', ?)").run(
        clientId, doc.client_name ?? null, JSON.stringify(doc.redirect_uris), nowIso(),
      );
      return db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as ClientRow;
    }
    return db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as ClientRow | undefined;
  }

  // RFC 7591 Dynamic Client Registration (kept for clients without CIMD support).
  r.post("/oauth/register", json(), (req, res) => {
    const body = req.body ?? {};
    const uris: unknown = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string" && /^https?:\/\//.test(u))) {
      oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must be a non-empty array of absolute URLs");
      return;
    }
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none") {
      oauthError(res, 400, "invalid_client_metadata", "only public clients (token_endpoint_auth_method=none) are supported");
      return;
    }
    const clientId = `wcl_${randomUUID()}`;
    db.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris, registration, created_at) VALUES (?, ?, ?, 'dcr', ?)").run(
      clientId, body.client_name ?? null, JSON.stringify(uris), nowIso(),
    );
    res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: body.client_name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  interface AuthzParams { client_id: string; redirect_uri: string; state?: string; code_challenge: string; scope: string; resource: string }

  async function validateAuthz(q: Record<string, unknown>): Promise<{ ok: true; p: AuthzParams; client: ClientRow } | { ok: false; status: number; msg: string; redirect?: string }> {
    const s = (k: string) => (typeof q[k] === "string" ? (q[k] as string) : undefined);
    const clientId = s("client_id"), redirectUri = s("redirect_uri");
    if (!clientId || !redirectUri) return { ok: false, status: 400, msg: "client_id and redirect_uri are required" };
    let client: ClientRow | undefined;
    try { client = await resolveClient(clientId); } catch (e) { return { ok: false, status: 400, msg: `client metadata: ${(e as Error).message}` }; }
    if (!client) return { ok: false, status: 400, msg: "unknown client_id" };
    // Never redirect to an unregistered URI (open-redirect protection): show the error here instead.
    if (!redirectAllowed(JSON.parse(client.redirect_uris), redirectUri)) return { ok: false, status: 400, msg: "redirect_uri is not registered for this client" };
    const fail = (msg: string) => ({ ok: false as const, status: 302, msg, redirect: `${redirectUri}${redirectUri.includes("?") ? "&" : "?"}${new URLSearchParams({ error: "invalid_request", error_description: msg, ...(s("state") ? { state: s("state")! } : {}), iss: cfg.publicUrl })}` });
    if (s("response_type") !== "code") return fail("response_type must be code");
    if (!s("code_challenge") || s("code_challenge_method") !== "S256") return fail("PKCE with code_challenge_method=S256 is required");
    const resource = (s("resource") ?? cfg.mcpUrl).replace(/\/$/, "");
    if (resource !== cfg.mcpUrl && resource !== cfg.publicUrl) return fail(`resource must be ${cfg.mcpUrl}`);
    const requested = (s("scope") ?? SCOPES.join(" ")).split(" ").filter(Boolean);
    const scope = requested.filter((x) => [...SCOPES, "offline_access"].includes(x as any));
    if (!scope.includes("wattle:tools")) scope.push("wattle:tools");
    return { ok: true, client, p: { client_id: clientId, redirect_uri: redirectUri, state: s("state"), code_challenge: s("code_challenge")!, scope: scope.join(" "), resource: cfg.mcpUrl } };
  }

  function issueCode(p: AuthzParams, accountId: string): string {
    const code = token("wac");
    db.prepare(
      "INSERT INTO auth_codes (code_hash, client_id, account_id, redirect_uri, code_challenge, resource, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(sha256(code), p.client_id, accountId, p.redirect_uri, p.code_challenge, p.resource, p.scope, Math.floor(Date.now() / 1000) + CODE_TTL);
    const qs = new URLSearchParams({ code, iss: cfg.publicUrl, ...(p.state ? { state: p.state } : {}) });
    return `${p.redirect_uri}${p.redirect_uri.includes("?") ? "&" : "?"}${qs}`;
  }

  function signIn(email: string, businessName: string | undefined, client: ClientRow, redirectUri: string): Account {
    let acct = findAccountByEmail(db, email);
    if (!acct) acct = createAccount(db, { email, businessName, channel: channelForClient(client, redirectUri) });
    trackFunnel(db, acct.id, "installed", { client: client.client_name ?? client.client_id, registration: client.registration });
    return acct;
  }

  r.get("/oauth/authorize", async (req, res) => {
    const v = await validateAuthz(req.query as Record<string, unknown>);
    if (!v.ok) {
      if (v.redirect) { res.redirect(302, v.redirect); return; }
      res.status(v.status).send(page("Can't connect", `<h1>Can't connect</h1><p class="warn">${esc(v.msg)}</p>`));
      return;
    }
    const hint = typeof req.query.login_hint === "string" ? req.query.login_hint : "";
    if (cfg.oauthAutoApprove && hint) {
      const acct = signIn(hint, undefined, v.client, v.p.redirect_uri);
      res.redirect(302, issueCode(v.p, acct.id));
      return;
    }
    const existing = hint ? findAccountByEmail(db, hint) : undefined;
    // Re-post every parameter the POST handler re-validates, including the fixed ones.
    const fields = { ...v.p, response_type: "code", code_challenge_method: "S256" };
    const hidden = Object.entries(fields).map(([k, val]) => (val ? `<input type="hidden" name="${esc(k)}" value="${esc(val)}">` : "")).join("");
    res.send(
      page(
        "Connect",
        `<h1>Connect to ${esc(v.client.client_name ?? "your AI assistant")}</h1>
         <p>${esc(v.client.client_name ?? "This app")} wants to use your tools on your behalf.</p>
         <ul class="scopes"><li>✓ Calculate GST and check ABNs</li><li>✓ Create and save invoices</li><li>✓ See your plan and usage</li></ul>
         <form method="post" action="/oauth/authorize">${hidden}
           <label for="email">Work email</label><input id="email" name="email" type="email" required value="${esc(hint)}" autocomplete="email">
           <label for="business">Business name <span class="pill">optional</span></label><input id="business" name="business_name" placeholder="Saltbush Coffee Roasters">
           <button type="submit">Allow and continue</button>
         </form>
         <p class="note">Free plan, no card. 50 tool calls a month. ${existing ? "Welcome back." : "New here? Signing in creates your account."}<br>
         Demo sign-in: in production this step is your identity provider (Google, Microsoft or a magic link).</p>`,
        { brand: brandFor(db, existing) },
      ),
    );
  });

  r.post("/oauth/authorize", form, async (req, res) => {
    const v = await validateAuthz(req.body ?? {});
    if (!v.ok) { res.status(400).send(page("Can't connect", `<h1>Can't connect</h1><p class="warn">${esc(v.msg)}</p>`)); return; }
    const email = String(req.body.email ?? "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { res.status(400).send(page("Can't connect", `<h1>Enter a valid email</h1>`)); return; }
    const acct = signIn(email, String(req.body.business_name ?? "").trim() || undefined, v.client, v.p.redirect_uri);
    res.redirect(302, issueCode(v.p, acct.id));
  });

  function issueTokens(clientId: string, accountId: string, scope: string, resource: string) {
    const access = token("wat"), refresh = token("wrt");
    const now = Math.floor(Date.now() / 1000);
    const ins = db.prepare("INSERT INTO tokens (token_hash, kind, client_id, account_id, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    ins.run(sha256(access), "access", clientId, accountId, scope, resource, now + ACCESS_TTL);
    ins.run(sha256(refresh), "refresh", clientId, accountId, scope, resource, now + REFRESH_TTL);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope };
  }

  r.post("/oauth/token", form, json(), (req, res) => {
    const b = req.body ?? {};
    const now = Math.floor(Date.now() / 1000);
    if (b.grant_type === "authorization_code") {
      const row = db.prepare("SELECT * FROM auth_codes WHERE code_hash = ?").get(sha256(String(b.code ?? ""))) as
        | { client_id: string; account_id: string; redirect_uri: string; code_challenge: string; resource: string; scope: string; expires_at: number; used: number }
        | undefined;
      if (!row || row.used || row.expires_at < now) { oauthError(res, 400, "invalid_grant", "code is invalid, expired or already used"); return; }
      // Single use, even when the rest of the request turns out to be wrong.
      db.prepare("UPDATE auth_codes SET used = 1 WHERE code_hash = ?").run(sha256(String(b.code)));
      if (row.client_id !== b.client_id) { oauthError(res, 400, "invalid_grant", "client_id mismatch"); return; }
      if (row.redirect_uri !== b.redirect_uri) { oauthError(res, 400, "invalid_grant", "redirect_uri mismatch"); return; }
      const verifier = String(b.code_verifier ?? "");
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || b64url(createHash("sha256").update(verifier).digest()) !== row.code_challenge) {
        oauthError(res, 400, "invalid_grant", "PKCE verification failed");
        return;
      }
      if (b.resource && String(b.resource).replace(/\/$/, "") !== row.resource) { oauthError(res, 400, "invalid_target", "resource does not match the authorization request"); return; }
      res.set("Cache-Control", "no-store").json(issueTokens(row.client_id, row.account_id, row.scope, row.resource));
      return;
    }
    if (b.grant_type === "refresh_token") {
      const h = sha256(String(b.refresh_token ?? ""));
      const row = db.prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'refresh'").get(h) as
        | { client_id: string; account_id: string; scope: string; resource: string; expires_at: number; revoked: number }
        | undefined;
      if (!row || row.expires_at < now || row.client_id !== b.client_id) { oauthError(res, 400, "invalid_grant", "refresh token is invalid"); return; }
      if (row.revoked) {
        // Reuse of a rotated refresh token signals theft: revoke the whole grant.
        db.prepare("UPDATE tokens SET revoked = 1 WHERE account_id = ? AND client_id = ?").run(row.account_id, row.client_id);
        oauthError(res, 400, "invalid_grant", "refresh token reuse detected; grant revoked");
        return;
      }
      db.prepare("UPDATE tokens SET revoked = 1 WHERE token_hash = ?").run(h);
      res.set("Cache-Control", "no-store").json(issueTokens(row.client_id, row.account_id, row.scope, row.resource));
      return;
    }
    oauthError(res, 400, "unsupported_grant_type", "use authorization_code or refresh_token");
  });

  r.post("/oauth/revoke", form, json(), (req, res) => {
    db.prepare("UPDATE tokens SET revoked = 1 WHERE token_hash = ?").run(sha256(String(req.body?.token ?? "")));
    res.status(200).end();
  });

  return r;
}

export function accountFromAuth(db: DB, auth: AuthInfo | undefined): Account | undefined {
  const id = auth?.extra?.accountId;
  return typeof id === "string" ? getAccount(db, id) : undefined;
}
