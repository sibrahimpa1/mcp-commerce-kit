import { createHash, randomBytes, randomUUID } from "node:crypto";
import cors from "cors";
import { Router, json, urlencoded, type Request, type Response } from "express";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import type { AuthInfo, OAuthMetadata, OAuthTokenVerifier } from "@modelcontextprotocol/server";
import type { Config } from "../config.js";
import { nowIso, type DB } from "../db.js";
import { createAccount, findAccountByEmail, getAccount, trackFunnel, type Account } from "../accounts.js";
import { brandFor } from "../partners/partners.js";
import { esc, page } from "../web/page.js";
import { allowFormRedirect, rateLimit, sameOriginOnly } from "../http.js";
import { fetchClientMetadata, isAllowedRedirectUri, isUrlClientId } from "./cimd.js";
import { createGrant, revokeGrant, touchGrant } from "./grants.js";

/**
 * A compact OAuth 2.1 authorization server for the MCP resource server, in
 * the shape Claude connectors expect (MCP authorization spec 2026-07-28):
 *  - discovery via RFC 9728 protected resource metadata + RFC 8414 AS metadata
 *  - Client ID Metadata Documents (preferred) and RFC 7591 DCR (legacy clients)
 *  - authorization code + PKCE S256 only, public clients, no implicit grant
 *  - RFC 8707 resource indicators: tokens are audience-bound to this MCP URL
 *  - RFC 9207 `iss` on the authorization response
 *  - short-lived access tokens, rotating refresh tokens, hashed at rest
 *  - every token belongs to a grant (one connected client); replaying a used
 *    code or refresh token revokes that grant and nothing else
 *
 * In production you'd usually delegate this to an IdP (Auth0, Cognito, WorkOS,
 * Stytch). Keeping it in-repo makes every step of the flow visible and testable.
 */
/** `wattle:tools` is full access. `wattle:read` lists only the tools that change nothing. */
export const SCOPES = ["wattle:tools", "wattle:read"] as const;
export const DEFAULT_SCOPE = "wattle:tools";
const CIMD_FRESH_MS = 86_400_000;
const CIMD_STALE_MS = 7 * CIMD_FRESH_MS;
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

interface ClientRow { client_id: string; client_name: string | null; redirect_uris: string; registration: string; fetched_at: string | null; created_at: string }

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
      .prepare("SELECT t.*, g.revoked_at FROM tokens t LEFT JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind = 'access' AND t.revoked = 0")
      .get(sha256(raw)) as { client_id: string; account_id: string; scope: string; resource: string; expires_at: number; grant_id: string | null; revoked_at: string | null } | undefined;
    if (!row || row.revoked_at) throw new OAuthError(OAuthErrorCode.InvalidToken, "Unknown or revoked access token");
    const scopes = row.scope.split(" ").filter(Boolean);
    if (!SCOPES.some((x) => scopes.includes(x))) throw new OAuthError(OAuthErrorCode.InsufficientScope, `One of ${SCOPES.join(", ")} is required`);
    if (row.grant_id) touchGrant(this.db, row.grant_id);
    return {
      token: raw,
      clientId: row.client_id,
      scopes,
      expiresAt: row.expires_at,
      resource: new URL(row.resource),
      extra: { accountId: row.account_id, grantId: row.grant_id },
    };
  }
}

export function authServerRouter(cfg: Config, db: DB): Router {
  const r = Router();
  const form = urlencoded({ extended: false });

  // Browser-based MCP clients call these three directly. Nothing else in the app is readable cross-origin.
  r.use(["/oauth/register", "/oauth/token", "/oauth/revoke"], cors({ origin: true }));
  r.use("/oauth/register", rateLimit(30));
  r.use(["/oauth/authorize", "/oauth/token", "/oauth/revoke"], rateLimit(240));

  const oauthError = (res: Response, status: number, error: string, description: string) =>
    res.status(status).set("Cache-Control", "no-store").json({ error, error_description: description });

  async function resolveClient(clientId: string): Promise<ClientRow | undefined> {
    if (isUrlClientId(clientId)) {
      const cached = db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as ClientRow | undefined;
      const age = cached ? Date.now() - Date.parse(cached.fetched_at ?? cached.created_at) : Infinity;
      if (cached && age < CIMD_FRESH_MS) return cached;
      try {
        const doc = await fetchClientMetadata(clientId, { allowInsecureLocalhost: cfg.allowInsecureCimd });
        db.prepare(
          `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, registration, created_at, fetched_at) VALUES (?, ?, ?, 'cimd', ?, ?)
           ON CONFLICT(client_id) DO UPDATE SET client_name = excluded.client_name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at`,
        ).run(clientId, doc.client_name?.slice(0, 100) ?? null, JSON.stringify(doc.redirect_uris), nowIso(), nowIso());
      } catch (e) {
        // A short outage at the client's host shouldn't break sign-in; a week without a valid document should.
        if (cached && age < CIMD_STALE_MS) return cached;
        throw e;
      }
    }
    return db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as ClientRow | undefined;
  }

  // RFC 7591 Dynamic Client Registration (kept for clients without CIMD support).
  r.post("/oauth/register", json({ limit: "16kb" }), (req, res) => {
    const body = req.body ?? {};
    const uris: unknown = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20 || !uris.every(isAllowedRedirectUri)) {
      oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must be https URLs, or http on localhost");
      return;
    }
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none") {
      oauthError(res, 400, "invalid_client_metadata", "only public clients (token_endpoint_auth_method=none) are supported");
      return;
    }
    if (body.client_name !== undefined && (typeof body.client_name !== "string" || body.client_name.length > 100)) {
      oauthError(res, 400, "invalid_client_metadata", "client_name must be a string of at most 100 characters");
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
    const requested = (s("scope") ?? DEFAULT_SCOPE).split(" ").filter(Boolean);
    const scope = requested.filter((x) => [...SCOPES, "offline_access"].includes(x as any));
    if (!SCOPES.some((x) => scope.includes(x))) scope.push(DEFAULT_SCOPE);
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
    const readOnly = !v.p.scope.split(" ").includes("wattle:tools");
    allowFormRedirect(res, v.p.redirect_uri);
    const existing = hint ? findAccountByEmail(db, hint) : undefined;
    // Re-post every parameter the POST handler re-validates, including the fixed ones.
    const fields = { ...v.p, response_type: "code", code_challenge_method: "S256" };
    const hidden = Object.entries(fields).map(([k, val]) => (val ? `<input type="hidden" name="${esc(k)}" value="${esc(val)}">` : "")).join("");
    res.send(
      page(
        "Connect",
        `<h1>Connect ${esc(v.client.client_name ?? "your AI assistant")}</h1>
         <p class="dest">Returns to ${esc(new URL(v.p.redirect_uri).host)}</p>
         <ul class="scopes"><li>Calculate GST, check ABNs, estimate BAS</li>${readOnly ? "" : "<li>Create and finalise invoices</li><li>Start a trial or open checkout</li>"}<li>See your plan and usage</li></ul>
         <form method="post" action="/oauth/authorize">${hidden}
           <label for="email">Work email</label><input id="email" name="email" type="email" required maxlength="254" value="${esc(hint)}" autocomplete="email">
           <label for="business">Business name <span class="opt">optional</span></label><input id="business" name="business_name" maxlength="120" autocomplete="organization">
           <button type="submit">Allow</button>
         </form>
         <p class="note">Free plan, no card. Demo sign-in: any email works.</p>`,
        { brand: brandFor(db, existing) },
      ),
    );
  });

  r.post("/oauth/authorize", sameOriginOnly, form, async (req, res) => {
    const v = await validateAuthz(req.body ?? {});
    if (!v.ok) { res.status(400).send(page("Can't connect", `<h1>Can't connect</h1><p class="warn">${esc(v.msg)}</p>`)); return; }
    const email = String(req.body.email ?? "").trim();
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { res.status(400).send(page("Can't connect", `<h1>Enter a valid email</h1>`)); return; }
    const acct = signIn(email, String(req.body.business_name ?? "").trim().slice(0, 120) || undefined, v.client, v.p.redirect_uri);
    res.redirect(302, issueCode(v.p, acct.id));
  });

  function issueTokens(grantId: string, clientId: string, accountId: string, scope: string, resource: string) {
    const access = token("wat"), refresh = token("wrt");
    const now = Math.floor(Date.now() / 1000);
    const ins = db.prepare("INSERT INTO tokens (token_hash, kind, client_id, account_id, scope, resource, expires_at, grant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    ins.run(sha256(access), "access", clientId, accountId, scope, resource, now + ACCESS_TTL, grantId);
    ins.run(sha256(refresh), "refresh", clientId, accountId, scope, resource, now + REFRESH_TTL, grantId);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope };
  }

  r.post("/oauth/token", form, json({ limit: "16kb" }), (req, res) => {
    const b = req.body ?? {};
    const now = Math.floor(Date.now() / 1000);
    if (b.grant_type === "authorization_code") {
      const h = sha256(String(b.code ?? ""));
      const row = db.prepare("SELECT * FROM auth_codes WHERE code_hash = ?").get(h) as
        | { client_id: string; account_id: string; redirect_uri: string; code_challenge: string; resource: string; scope: string; expires_at: number; used: number; grant_id: string | null }
        | undefined;
      if (row?.used && row.grant_id) {
        // Someone holds a copy of a code that was already redeemed (OAuth 2.1 §4.1.3).
        revokeGrant(db, row.grant_id, "code_reused");
        oauthError(res, 400, "invalid_grant", "code reuse detected; grant revoked");
        return;
      }
      if (!row || row.used || row.expires_at < now) { oauthError(res, 400, "invalid_grant", "code is invalid, expired or already used"); return; }
      // Single use, even when the rest of the request turns out to be wrong.
      db.prepare("UPDATE auth_codes SET used = 1 WHERE code_hash = ?").run(h);
      if (row.client_id !== b.client_id) { oauthError(res, 400, "invalid_grant", "client_id mismatch"); return; }
      if (row.redirect_uri !== b.redirect_uri) { oauthError(res, 400, "invalid_grant", "redirect_uri mismatch"); return; }
      const verifier = String(b.code_verifier ?? "");
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || b64url(createHash("sha256").update(verifier).digest()) !== row.code_challenge) {
        oauthError(res, 400, "invalid_grant", "PKCE verification failed");
        return;
      }
      if (b.resource && String(b.resource).replace(/\/$/, "") !== row.resource) { oauthError(res, 400, "invalid_target", "resource does not match the authorization request"); return; }
      const out = db.transaction(() => {
        const grantId = createGrant(db, row.account_id, row.client_id, row.scope);
        db.prepare("UPDATE auth_codes SET grant_id = ? WHERE code_hash = ?").run(grantId, h);
        return issueTokens(grantId, row.client_id, row.account_id, row.scope, row.resource);
      })();
      res.set("Cache-Control", "no-store").json(out);
      return;
    }
    if (b.grant_type === "refresh_token") {
      const h = sha256(String(b.refresh_token ?? ""));
      const row = db.prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'refresh'").get(h) as
        | { client_id: string; account_id: string; scope: string; resource: string; expires_at: number; revoked: number; grant_id: string }
        | undefined;
      if (!row || row.expires_at < now || row.client_id !== b.client_id) { oauthError(res, 400, "invalid_grant", "refresh token is invalid"); return; }
      if (row.revoked) {
        // Reuse of a rotated refresh token signals theft: revoke the whole grant.
        revokeGrant(db, row.grant_id, "refresh_reused");
        oauthError(res, 400, "invalid_grant", "refresh token reuse detected; grant revoked");
        return;
      }
      const out = db.transaction(() => {
        db.prepare("UPDATE tokens SET revoked = 1 WHERE token_hash = ?").run(h);
        return issueTokens(row.grant_id, row.client_id, row.account_id, row.scope, row.resource);
      })();
      res.set("Cache-Control", "no-store").json(out);
      return;
    }
    oauthError(res, 400, "unsupported_grant_type", "use authorization_code or refresh_token");
  });

  // RFC 7009: revoking a refresh token ends the grant, so its access tokens stop working too.
  r.post("/oauth/revoke", form, json({ limit: "16kb" }), (req: Request, res) => {
    const h = sha256(String(req.body?.token ?? ""));
    const row = db.prepare("SELECT kind, grant_id, client_id FROM tokens WHERE token_hash = ?").get(h) as { kind: string; grant_id: string | null; client_id: string } | undefined;
    if (row && (req.body.client_id === undefined || req.body.client_id === row.client_id)) {
      if (row.kind === "refresh" && row.grant_id) revokeGrant(db, row.grant_id, "client");
      else db.prepare("UPDATE tokens SET revoked = 1 WHERE token_hash = ?").run(h);
    }
    res.status(200).end();
  });

  return r;
}

export function accountFromAuth(db: DB, auth: AuthInfo | undefined): Account | undefined {
  const id = auth?.extra?.accountId;
  return typeof id === "string" ? getAccount(db, id) : undefined;
}
