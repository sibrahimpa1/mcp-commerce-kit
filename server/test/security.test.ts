import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { accountIdFor, getTokens, pkce, startTestServer, type TestServer } from "./helpers.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { fetchClientMetadata, isAllowedRedirectUri, isPrivateAddress } from "../src/oauth/cimd.js";
import { SYNTHETIC_REGISTER } from "../src/domain/abn.js";

let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s.close(); });

const form = (body: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
const jsonPost = (body: unknown, headers: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const mcp = (srv: TestServer, token: string) => fetch(srv.cfg.mcpUrl, jsonPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" }));
async function mcpClient(srv: TestServer, token: string) {
  const c = new Client({ name: "t", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(srv.cfg.mcpUrl), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
}

describe("configuration on a reachable host", () => {
  const base = { PUBLIC_URL: "https://mcp.wattle.example" };
  const good = { ...base, LINK_SIGNING_SECRET: "k".repeat(32), ADMIN_API_KEY: "a".repeat(24), ALLOW_DEMO_SIGN_IN: "1" };
  it("refuses to start with localhost defaults", () => {
    expect(() => loadConfig(base)).toThrow(/LINK_SIGNING_SECRET.*ADMIN_API_KEY.*ALLOW_DEMO_SIGN_IN/);
    expect(() => loadConfig({ ...good, LINK_SIGNING_SECRET: "change-me" })).toThrow(/LINK_SIGNING_SECRET/);
    expect(() => loadConfig({ ...good, OAUTH_AUTO_APPROVE: "1" })).toThrow(/AUTO_APPROVE/);
    expect(loadConfig(good).adminKey).toBe("a".repeat(24));
  });
  it("needs a webhook secret as soon as there is a Stripe key, and never ships a known one", () => {
    expect(() => loadConfig({ STRIPE_SECRET_KEY: "sk_test_x" })).toThrow(/STRIPE_WEBHOOK_SECRET/);
    expect(loadConfig({}).stripeWebhookSecret).not.toBe(loadConfig({}).stripeWebhookSecret);
    expect(loadConfig({}).linkSecret).not.toBe(loadConfig({}).linkSecret);
  });
  it("listens on loopback unless told otherwise", () => expect(loadConfig({}).host).toBe("127.0.0.1"));
});

describe("browser boundary", () => {
  it("gives other origins no read access to the console API", async () => {
    const res = await fetch(`${s.url}/api/gtm/overview`, { headers: { origin: "https://evil.example" } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const meta = await fetch(`${s.url}/.well-known/oauth-authorization-server`, { headers: { origin: "https://app.example" } });
    expect(meta.headers.get("access-control-allow-origin")).toBe("*");
  });
  it("refuses cross-origin writes to the console, consent and checkout", async () => {
    for (const path of ["/api/gtm/demo-partner", "/oauth/authorize", "/billing/demo-checkout/x/pay"]) {
      expect((await fetch(`${s.url}${path}`, jsonPost({}, { origin: "https://evil.example" }))).status, path).toBe(403);
      expect((await fetch(`${s.url}${path}`, jsonPost({}, { "sec-fetch-site": "cross-site" }))).status, path).toBe(403);
    }
  });
  it("sends framing, sniffing and content policies on every response", async () => {
    for (const path of ["/healthz", "/oauth/authorize", "/billing/success", "/nope"]) {
      const h = (await fetch(`${s.url}${path}`)).headers;
      expect(h.get("x-frame-options"), path).toBe("DENY");
      expect(h.get("x-content-type-options"), path).toBe("nosniff");
      expect(h.get("content-security-policy"), path).toMatch(/frame-ancestors 'none'/);
      expect(h.get("referrer-policy"), path).toBe("same-origin");
    }
  });
  it("answers bad input without internals", async () => {
    const res = await fetch(`${s.url}/oauth/register`, jsonPost("{nope"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "malformed request" });
    const big = await fetch(`${s.url}/oauth/register`, jsonPost({ client_name: "x".repeat(20_000) }));
    expect(big.status).toBe(413);
  });
  it("limits registration", async () => {
    const t = await startTestServer();
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await fetch(`${t.url}/oauth/register`, jsonPost({}))).status;
    expect(last).toBe(429);
    await t.close();
  });
  it("checks the admin key when one is set", async () => {
    const t = await startTestServer({ ADMIN_API_KEY: "correct-horse-battery-staple" });
    expect((await fetch(`${t.url}/api/gtm/overview`)).status).toBe(401);
    expect((await fetch(`${t.url}/api/gtm/overview`, { headers: { "x-admin-key": "correct-horse-battery-stapl" } })).status).toBe(401);
    expect((await fetch(`${t.url}/api/gtm/overview`, { headers: { "x-admin-key": "correct-horse-battery-staple" } })).status).toBe(200);
    await t.close();
  });
});

describe("partner API", () => {
  it("never returns the key hash or Stripe ids", async () => {
    const { apiKey, partner } = await fetch(`${s.url}/api/gtm/demo-partner`, jsonPost({ model: "reseller" })).then((r) => r.json());
    expect(partner).not.toHaveProperty("api_key_hash");
    const auth = { authorization: `Bearer ${apiKey}` };
    expect(await fetch(`${s.url}/partner/v1/me`, { headers: auth }).then((r) => r.json())).not.toHaveProperty("api_key_hash");
    const made = await fetch(`${s.url}/partner/v1/clients`, jsonPost({ email: "p@client.example", businessName: "P", plan: "pro" }, auth)).then((r) => r.json());
    expect(made.account).not.toHaveProperty("stripe_customer_id");
  });
  it("shows a partner only its own clients", async () => {
    const other = await fetch(`${s.url}/api/gtm/demo-partner`, jsonPost({ model: "referral" })).then((r) => r.json());
    expect(await fetch(`${s.url}/partner/v1/clients`, { headers: { authorization: `Bearer ${other.apiKey}` } }).then((r) => r.json())).toEqual([]);
  });
});

describe("client metadata fetch", () => {
  it("knows private addresses in every notation", () => {
    for (const ip of ["10.1.2.3", "100.64.0.1", "127.0.0.2", "169.254.169.254", "172.31.0.1", "192.168.1.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "not-an-ip"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["1.1.1.1", "172.32.0.1", "2606:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("refuses a public-looking name that resolves to this machine", async () => {
    // *.localhost resolves to loopback without any network.
    await expect(fetchClientMetadata("https://metadata.localhost/c.json")).rejects.toThrow(/private address|ENOTFOUND|EAI_AGAIN/);
    await expect(fetchClientMetadata("https://[::ffff:127.0.0.1]/c.json")).rejects.toThrow(/private/);
    await expect(fetchClientMetadata("https://2130706433/c.json")).rejects.toThrow(/private/);
  });
  it("stops reading an oversized document and does not follow redirects", async () => {
    let sent = 0;
    const srv = createServer((req, res) => {
      if (req.url === "/redirect.json") { res.writeHead(302, { location: "http://169.254.169.254/latest" }).end(); return; }
      const t = setInterval(() => { sent += 8192; res.write("x".repeat(8192)); }, 1);
      res.on("close", () => clearInterval(t));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const at = `http://localhost:${(srv.address() as AddressInfo).port}`;
    await expect(fetchClientMetadata(`${at}/big.json`, { allowInsecureLocalhost: true })).rejects.toThrow(/too large/);
    expect(sent).toBeLessThan(500_000);
    await expect(fetchClientMetadata(`${at}/redirect.json`, { allowInsecureLocalhost: true })).rejects.toThrow(/302/);
    srv.closeAllConnections();
    srv.close();
  });
  it("only accepts redirect targets that keep the code private", async () => {
    expect(isAllowedRedirectUri("https://app.example/cb")).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:5/cb")).toBe(true);
    for (const bad of ["http://app.example/cb", "javascript:alert(1)", "https://u:p@app.example/cb", "https://app.example/cb#x", 7]) expect(isAllowedRedirectUri(bad), String(bad)).toBe(false);
    expect((await fetch(`${s.url}/oauth/register`, jsonPost({ redirect_uris: ["http://app.example/cb"] }))).status).toBe(400);
    expect((await fetch(`${s.url}/oauth/register`, jsonPost({ redirect_uris: ["https://app.example/cb"], client_name: { a: 1 } }))).status).toBe(400);
  });
});

describe("grants", () => {
  it("revokes the tokens of a code that is redeemed twice", async () => {
    const reg = await fetch(`${s.url}/oauth/register`, jsonPost({ redirect_uris: ["http://127.0.0.1:1/cb"] })).then((r) => r.json());
    const { challenge, verifier } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://127.0.0.1:1/cb", code_challenge: challenge, code_challenge_method: "S256", login_hint: "replay@x.example" });
    const code = new URL((await fetch(`${s.url}/oauth/authorize?${q}`, { redirect: "manual" })).headers.get("location")!).searchParams.get("code")!;
    const redeem = () => fetch(`${s.url}/oauth/token`, form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: "http://127.0.0.1:1/cb" }));
    const tok = await (await redeem()).json();
    expect((await mcp(s, tok.access_token)).status).toBe(200);
    expect((await redeem()).status).toBe(400);
    expect((await mcp(s, tok.access_token)).status).toBe(401);
  });

  it("keeps a second session of the same account alive when one is compromised", async () => {
    const a = await getTokens(s, "two@x.example"), b = await getTokens(s, "two@x.example");
    const refresh = () => fetch(`${s.url}/oauth/token`, form({ grant_type: "refresh_token", refresh_token: a.tokens.refresh_token, client_id: a.clientId }));
    await refresh();
    await refresh();
    expect((await mcp(s, a.tokens.access_token)).status).toBe(401);
    expect((await mcp(s, b.tokens.access_token)).status).toBe(200);
    const g = s.db.prepare("SELECT revoke_reason FROM oauth_grants WHERE account_id = ? AND revoked_at IS NOT NULL").all(accountIdFor(s.db, "two@x.example"));
    expect(g).toEqual([{ revoke_reason: "refresh_reused" }]);
  });

  it("ends the access token when the refresh token is revoked", async () => {
    const { tokens, clientId } = await getTokens(s, "revoke@x.example");
    await fetch(`${s.url}/oauth/revoke`, form({ token: tokens.refresh_token, client_id: "someone-else" }));
    expect((await mcp(s, tokens.access_token)).status).toBe(200);
    await fetch(`${s.url}/oauth/revoke`, form({ token: tokens.refresh_token, client_id: clientId }));
    expect((await mcp(s, tokens.access_token)).status).toBe(401);
  });

  it("hides every tool that changes something from a read-only token", async () => {
    const { tokens } = await getTokens(s, "read@x.example", "wattle:read");
    const c = await mcpClient(s, tokens.access_token);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("calculate_gst");
    for (const w of ["create_invoice", "finalize_invoice", "start_trial", "upgrade_plan"]) expect(names).not.toContain(w);
    await expect(c.callTool({ name: "start_trial", arguments: {} })).rejects.toThrow();
    expect(s.db.prepare("SELECT status FROM accounts WHERE email = 'read@x.example'").get()).toEqual({ status: "free" });
    await c.close();
  });
});

describe("tool calls", () => {
  const seller = { name: SYNTHETIC_REGISTER[0].entityName, abn: SYNTHETIC_REGISTER[0].abn };
  it("never serves more than the free allowance to parallel calls", async () => {
    const { tokens } = await getTokens(s, "race@x.example");
    const id = accountIdFor(s.db, "race@x.example");
    const ins = s.db.prepare("INSERT INTO usage_events (account_id, tool, outcome, created_at) VALUES (?, 'calculate_gst', 'ok', ?)");
    for (let i = 0; i < 48; i++) ins.run(id, new Date().toISOString());
    const c = await mcpClient(s, tokens.access_token);
    const res = await Promise.all(Array.from({ length: 10 }, () => c.callTool({ name: "calculate_gst", arguments: { amount: 1, mode: "add" } })));
    expect(res.filter((r) => !(r.structuredContent as any).upgradeRequired)).toHaveLength(2);
    await c.close();
  });
  it("numbers an invoice once, and doesn't count a failed call", async () => {
    const { tokens } = await getTokens(s, "fin@x.example");
    const id = accountIdFor(s.db, "fin@x.example");
    s.db.prepare("UPDATE accounts SET plan = 'pro', status = 'active' WHERE id = ?").run(id);
    const c = await mcpClient(s, tokens.access_token);
    const make = async () => ((await c.callTool({ name: "create_invoice", arguments: { seller, buyer: { name: "B" }, lines: [{ description: "x", unitPrice: 1 }] } })).structuredContent as any).invoiceId;
    const fin = async (invoiceId: string) => (await c.callTool({ name: "finalize_invoice", arguments: { invoiceId } })).structuredContent as any;
    const [a, b] = [await make(), await make()];
    expect((await fin(a)).invoice.number).toBe("INV-0001");
    expect((await fin(a)).invoice.number).toBe("INV-0001");
    expect((await fin(b)).invoice.number).toBe("INV-0002");
    const count = () => (s.db.prepare("SELECT COUNT(*) AS n FROM usage_events WHERE account_id = ? AND outcome = 'ok'").get(id) as { n: number }).n;
    const before = count();
    expect((await c.callTool({ name: "finalize_invoice", arguments: { invoiceId: "inv_missing" } })).isError).toBe(true);
    expect(count()).toBe(before);
    await c.close();
  });
  it("can't finalise another account's invoice", async () => {
    const { tokens } = await getTokens(s, "other@x.example");
    s.db.prepare("UPDATE accounts SET plan = 'pro', status = 'active' WHERE email = 'other@x.example'").run();
    const { id } = s.db.prepare("SELECT id FROM invoices WHERE account_id = ? LIMIT 1").get(accountIdFor(s.db, "fin@x.example")) as { id: string };
    const c = await mcpClient(s, tokens.access_token);
    expect((await c.callTool({ name: "finalize_invoice", arguments: { invoiceId: id } })).isError).toBe(true);
    await c.close();
  });
});

describe("database", () => {
  it("upgrades a first-release database in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "wattle-"));
    const path = join(dir, "old.db");
    const fresh = openDb(":memory:");
    // The first release is the base schema without the migrations.
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL, business_name TEXT, plan TEXT NOT NULL DEFAULT 'free', status TEXT NOT NULL DEFAULT 'free', region TEXT NOT NULL DEFAULT 'AU', channel TEXT NOT NULL DEFAULT 'marketplace', partner_id TEXT, stripe_customer_id TEXT, stripe_subscription_id TEXT, trial_ends_at TEXT, period_start TEXT NOT NULL, synthetic INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE tokens (token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, account_id TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE invoices (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, number TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', data TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO accounts (id, email, period_start, created_at) VALUES ('a1','a@x.example','2026-11-01','2026-11-01');
      INSERT INTO tokens VALUES ('h1','access','c1','a1','wattle:tools','r',1,0), ('h2','refresh','c1','a1','wattle:tools','r',1,0);
      INSERT INTO invoices VALUES ('i1','a1','INV-0007','final','{}','2026-11-01');`);
    old.close();
    const db = openDb(path);
    const grants = db.prepare("SELECT DISTINCT grant_id FROM tokens").all();
    expect(grants).toHaveLength(1);
    expect(grants[0].grant_id).toMatch(/^grt_/);
    expect(db.prepare("SELECT invoice_seq FROM accounts").get()).toEqual({ invoice_seq: 7 });
    expect(db.prepare("PRAGMA user_version").get()).toEqual(fresh.prepare("PRAGMA user_version").get());
    db.close();
    openDb(path).close(); // opening again is a no-op
    rmSync(dir, { recursive: true });
  });
  it("rolls back an inner step without losing the outer transaction", () => {
    const db = openDb(":memory:");
    const add = (id: string) => db.prepare("INSERT INTO webhook_events VALUES (?, 't', 'now')").run(id);
    db.transaction(() => {
      add("outer");
      expect(() => db.transaction(() => { add("inner"); throw new Error("x"); })()).toThrow("x");
    })();
    expect(db.prepare("SELECT id FROM webhook_events").all()).toEqual([{ id: "outer" }]);
  });
});
