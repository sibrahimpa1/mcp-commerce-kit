import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { loadConfig, type Config } from "../src/config.js";
import { openDb, type DB } from "../src/db.js";
import { createApp } from "../src/app.js";
import type { BillingProvider } from "../src/billing/stripe.js";

export interface TestServer { url: string; cfg: Config; db: DB; billing: BillingProvider; state: { stopping: boolean }; close: () => Promise<void> }

export async function startTestServer(env: Record<string, string> = {}): Promise<TestServer> {
  const server: Server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const cfg = loadConfig({ PORT: String(port), DATABASE_PATH: ":memory:", OAUTH_AUTO_APPROVE: "1", SEED_ON_BOOT: "0", ...env });
  const db = openDb(":memory:");
  const { app, billing, state } = createApp(cfg, db);
  server.on("request", app);
  return { url: cfg.publicUrl, cfg, db, billing, state, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Register a DCR client and run the auto-approved authorization code flow by hand. */
export async function getTokens(s: TestServer, email = "owner@saltbush.example", scope = "wattle:tools") {
  const redirect = "http://127.0.0.1:9999/callback";
  const reg = await fetch(`${s.url}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  }).then((r) => r.json());
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({
    response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge,
    code_challenge_method: "S256", state: "xyz", resource: s.cfg.mcpUrl, scope, login_hint: email,
  });
  const authz = await fetch(`${s.url}/oauth/authorize?${q}`, { redirect: "manual" });
  const loc = new URL(authz.headers.get("location")!);
  const tok = await fetch(`${s.url}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect, resource: s.cfg.mcpUrl }),
  }).then((r) => r.json());
  return { clientId: reg.client_id as string, redirect, location: loc, tokens: tok as { access_token: string; refresh_token: string } };
}

export function accountIdFor(db: DB, email: string): string {
  return (db.prepare("SELECT id FROM accounts WHERE email = ?").get(email) as { id: string }).id;
}
