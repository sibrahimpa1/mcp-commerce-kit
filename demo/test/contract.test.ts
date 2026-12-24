/**
 * The same requests, in the same order, to the server on Node and to the demo's
 * copy of it. Both are seeded for the same moment, so every answer must match:
 * status, headers and body. Only made-up ids and secrets may differ, and times
 * by a minute.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import initSqlJs from "sql.js";
import { afterAll, beforeAll, expect, test } from "vitest";
import { PUBLIC_URL, isServerPath } from "../src/backend/address";
import { Demo, answerOwnCalls } from "../src/backend/serve";

// `require` goes past the aliases, to the real modules.
const require = createRequire(`${import.meta.dirname}/../../server/package.json`);
const { createHash, randomBytes }: typeof import("node:crypto") = require("node:crypto");
const { readFileSync }: typeof import("node:fs") = require("node:fs");

interface Answer { status: number; headers: Record<string, string>; body: any }
type Send = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Answer>;

const HEADERS = ["content-type", "location", "cache-control", "content-disposition", "content-security-policy", "www-authenticate", "x-content-type-options", "x-frame-options", "referrer-policy", "access-control-allow-origin"];
const realFetch = globalThis.fetch;
/** A few minutes ago, so that nothing in the data falls due between the two starts. */
const SEED_AT = Date.now() - 5 * 60_000;
let child: ChildProcess, demo: Demo, sql: Awaited<ReturnType<typeof initSqlJs>>;
let node: Send, web: Send;

const parse = (text: string) => { const sse = /^data: (.*)$/m.exec(text); try { return JSON.parse(sse ? sse[1] : text); } catch { return text; } };
const encode = (body: unknown) => (body === undefined ? undefined : body instanceof URLSearchParams ? body.toString() : typeof body === "string" ? body : JSON.stringify(body));
const headersFor = (body: unknown, extra: Record<string, string> = {}) => ({ accept: "application/json, text/event-stream", "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json" }), ...extra });
const answer = async (r: Response): Promise<Answer> => ({ status: r.status, headers: Object.fromEntries(HEADERS.map((h) => [h, r.headers.get(h) ?? ""])), body: parse(await r.text()) });

beforeAll(async () => {
  child = spawn(process.execPath, [require.resolve("tsx/cli"), `${import.meta.dirname}/node-server.ts`], { env: { PATH: process.env.PATH, PUBLIC_URL, SEED_AT: String(SEED_AT) }, stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<string>((ok, no) => {
    child.stdout!.on("data", (d) => { const m = /port=(\d+)/.exec(String(d)); if (m) ok(m[1]); });
    child.on("exit", () => no(new Error("the Node server did not start")));
  });
  node = async (method, path, body, extra) => answer(await realFetch(`http://127.0.0.1:${port}${path}`, { method, headers: headersFor(body, extra), body: encode(body), redirect: "manual" }));

  sql = await initSqlJs();
  demo = new Demo(sql, undefined, new Date(SEED_AT));
  answerOwnCalls(() => demo);
  await demo.jobs();
  web = async (method, path, body, extra) => answer(await demo.fetch({ method, url: path, headers: headersFor(body, extra), body: new TextEncoder().encode(encode(body) ?? "") }));
}, 60_000);
afterAll(() => { child?.kill(); });

const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
/** Ids, keys and tokens made at random. Seeded ids come from the seed's own generator and are compared as they are. */
const RANDOM = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}|\b(?:evt_demo|in_demo|sub_demo|cus_demo|cs_demo|sess|ptn|wpk|acct|grant|grt|req|rul|mcp|inv|DRAFT|wat|wrt)[-_][\w-]{6,}|(?<=(?:sig|t|exp|code|token|key|secret|nonce)=)[\w.%-]{8,}|[A-Za-z0-9_-]{32,}/g;

function differences(a: any, b: any, at = ""): string[] {
  if (typeof a === "string" && typeof b === "string") {
    if (a === b) return [];
    const ta = a.match(ISO) ?? [], tb = b.match(ISO) ?? [];
    const near = ta.length === tb.length && ta.every((t, i) => Math.abs(Date.parse(t) - Date.parse(tb[i])) < 60_000);
    const plain = (s: string) => s.replace(ISO, "<time>").replace(RANDOM, "<id>");
    return near && plain(a) === plain(b) ? [] : [`${at}: ${a.slice(0, 300)} ≠ ${b.slice(0, 300)}`];
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => (k in a && k in b ? differences(a[k], b[k], `${at}.${k}`) : [`${at}.${k}: only in ${k in a ? "node" : "demo"}`]));
  }
  if (a === b) return [];
  if (/\.(ms|durationMs|created|exp|iat|client_id_issued_at)$/.test(at) && typeof a === typeof b) return []; // measured, or seconds since 1970
  return [`${at}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`];
}

/** Send to both and compare. Arguments that depend on earlier answers are made for each side. */
type Args = [method: string, path: string, body?: unknown, headers?: Record<string, string>];
async function both(make: Args | ((side: 0 | 1) => Args), status = 200): Promise<[Answer, Answer]> {
  const args = typeof make === "function" ? make : () => make;
  const pair = [await node(...args(0)), await web(...args(1))] as [Answer, Answer];
  const name = args(0).slice(0, 2).join(" ");
  expect(differences(pair[0], pair[1]), name).toEqual([]);
  expect(pair[0].status, `${name}: ${JSON.stringify(pair[0].body).slice(0, 300)}`).toBe(status);
  return pair;
}
const C = "/api/console";

test("every page's data", async () => {
  for (const p of ["/meta", "/accounts", "/accounts?filter=all&q=harbour&offset=0", "/accounts?filter=trialing", "/accounts?filter=past_due", "/accounts?filter=canceled", "/accounts?filter=free&offset=50", "/requests", "/requests?outcome=denied", "/deliveries", "/deliveries?outcome=failed", "/metering", `/metering?month=${new Date(SEED_AT - 30 * 86_400_000).toISOString().slice(0, 7)}`]) await both(["GET", C + p]);
  for (const p of ["/api/plans", "/api/session", "/api/gtm/overview", "/api/gtm/funnel", "/api/gtm/funnel?region=NZ", "/api/gtm/revenue", "/api/gtm/usage", "/api/gtm/partners", "/api/gtm/events", "/api/gtm/simulator", "/api/gtm/price-book", "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp"]) await both(["GET", p]);
  const [{ body }] = await both(["GET", `${C}/accounts`]);
  for (const r of body.rows.slice(0, 26)) await both(["GET", `${C}/accounts/${r.id}`]);
  const [{ body: q }] = await both(["GET", `${C}/requests`]);
  for (const r of q.rows.slice(0, 10)) await both(["GET", `${C}/requests/${r.id}`]);
  const [{ body: d }] = await both(["GET", `${C}/deliveries`]);
  for (const r of d.rows.slice(0, 10)) await both(["GET", `${C}/deliveries/${r.id}`]);
}, 60_000);

test("refusals", async () => {
  await both(["GET", "/api/nothing"], 404);
  await both(["GET", `${C}/accounts/acct_none`], 404);
  await both(["GET", `${C}/accounts?filter=wrong`], 400);
  await both(["POST", `${C}/call`, "{"], 400);
  await both(["POST", `${C}/call`, { a: "x".repeat(70_000) }], 413);
  await both(["POST", "/api/gtm/replay", { proPrice: -1 }], 400);
  await both(["POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }], 401);
  await both(["GET", "/partner/v1/me"], 401);
  await both(["POST", `${C}/call`, {}, { "sec-fetch-site": "cross-site" }], 403);
  await both(["POST", "/oauth/token", new URLSearchParams({ grant_type: "password" })], 400);
  await both(["GET", "/oauth/authorize?client_id=none"], 400);
  await both(["POST", "/billing/webhook", { id: "evt_x" }, { "stripe-signature": "t=1,v1=00" }], 400);
});

test("an account's life", async () => {
  const [{ body: list }] = await both(["GET", `${C}/accounts?filter=active`]);
  const id = list.rows.filter((r: any) => r.plan === "pro")[3].id;
  let now = await both(["GET", `${C}/accounts/${id}`]);
  const act = async (path: string, body: object = {}, method = "POST", status = 200) => {
    const r = await both((s) => [method, `${C}/accounts/${id}/${path}`, { version: now[s].body.account.version, ...body }], status);
    if (status === 200 && r[0].body.account) now = r;
    return r;
  };
  await act("plan/preview", { plan: "business" });
  await act("plan", { plan: "business" });
  await act("plan", { plan: "pro" });
  await act("rules", { kind: "calls", amount: 100, reason: "Support case 9", days: 30 });
  await act("rules", { kind: "feature", reason: "No feature named" }, "POST", 400);
  await both((s) => ["POST", `${C}/accounts/${id}/rules/${now[s].body.rules[0].id}/end`, { version: now[s].body.account.version }]);
  now = await both(["GET", `${C}/accounts/${id}`]);
  await act("card", { card: "declined" });
  for (const days of [20, 40, 60]) await act("clock", { to: new Date(SEED_AT + days * 86_400_000).toISOString() });
  await act("clock", {}, "DELETE");
  await act("cancel", { cancel: true });
  await act("cancel", { cancel: true, version: 1 }, "POST", 409);
  const last = (s: 0 | 1) => now[s].body.activity.find((x: any) => x.undo)?.undo;
  expect(last(0)).toBeTruthy();
  await both((s) => ["POST", `${C}/accounts/${id}/undo`, { auditId: last(s) }]);
  await both(["GET", `${C}/accounts/${id}`]);
});

test("test calls, webhooks and metering", async () => {
  const [{ body: free }] = await both(["GET", `${C}/accounts?filter=free`]);
  const accountId = free.rows[0].id;
  await both(["POST", `${C}/call`, { accountId, tool: "check_abns_bulk", args: { abns: ["53 004 085 616"] } }]);
  await both(["POST", `${C}/call`, { accountId, tool: "calculate_gst", args: { amount: 110, mode: "remove" } }]);
  for (const type of ["invoice.payment_failed", "customer.subscription.updated", "invoice.paid", "customer.subscription.deleted"]) for (const fault of ["none", "twice", "late", "signature"]) await both(["POST", `${C}/deliveries/test`, { accountId, type, fault }]);
  const [{ body: failed }] = await both(["GET", `${C}/deliveries?outcome=failed`]);
  await both(["POST", `${C}/deliveries/${failed.rows[0].id}/replay`, {}]);
  const [{ body: m }] = await both(["GET", `${C}/metering`]);
  for (const fault of ["down", "timeout", "lost"]) await both(["POST", `${C}/metering/send`, { fault }]);
  await both(["POST", `${C}/metering/send`, {}]);
  if (m.rows?.length) await both(["POST", `${C}/metering/fix`, { month: m.month, keys: m.rows.slice(0, 3).map((r: any) => r.key) }]);
  await both(["GET", `${C}/metering`]);
  await both(["GET", `${C}/requests?account=${accountId}`]);
});

test("pricing, its export, and a partner", async () => {
  const change = { proPrice: 25, businessPrice: 99, proIncluded: 1000, businessIncluded: 5000, proOverage: 3, businessOverage: 1, freeQuota: 50, elasticity: 0.8, policy: "all", capPct: 20 };
  for (const policy of ["all", "cap", "keep"]) await both(["POST", "/api/gtm/replay", { ...change, policy }]);
  await both(["POST", "/api/gtm/replay?format=csv", change]);
  const [{ body: sim }] = await both(["GET", "/api/gtm/simulator"]);
  await both(["POST", "/api/gtm/simulate", { ...sim.levers, proPrice: 49 }]);

  const made = await both(["POST", "/api/gtm/demo-partner", { name: "Demo Agency", model: "reseller" }], 201);
  const auth = (s: 0 | 1) => ({ authorization: `Bearer ${made[s].body.apiKey}` });
  const client = { email: "owner@client.example", businessName: "Client Pty Ltd", plan: "pro" };
  await both((s) => ["GET", "/partner/v1/me", undefined, auth(s)]);
  await both((s) => ["POST", "/partner/v1/clients", client, auth(s)], 201);
  await both((s) => ["POST", "/partner/v1/clients", { email: "no" }, auth(s)], 400);
  await both((s) => ["GET", "/partner/v1/clients", undefined, auth(s)]);
  await both((s) => ["GET", "/partner/v1/statement", undefined, auth(s)]);
});

test("sign in, invoice in the chat, trial, checkout", async () => {
  const redirect = `${PUBLIC_URL}/chat/`;
  const reg = await both(["POST", "/oauth/register", { client_name: "Chat", redirect_uris: [redirect], token_endpoint_auth_method: "none" }], 201);
  const verifier = randomBytes(32).toString("base64url");
  const ask = (s: 0 | 1) => new URLSearchParams({ response_type: "code", client_id: reg[s].body.client_id, redirect_uri: redirect, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "xyz", scope: "wattle:tools", resource: `${PUBLIC_URL}/mcp` });
  await both((s) => ["GET", `/oauth/authorize?${ask(s)}`]);
  const yes = (s: 0 | 1) => { const f = ask(s); f.set("email", "owner@saltbush.example"); f.set("business_name", "Saltbush Coffee Roasters"); return f; };
  const back = await both((s) => ["POST", "/oauth/authorize", yes(s)], 302);
  const code = (s: 0 | 1) => new URL(back[s].headers.location).searchParams.get("code")!;
  const swap = (s: 0 | 1): Args => ["POST", "/oauth/token", new URLSearchParams({ grant_type: "authorization_code", code: code(s), code_verifier: verifier, client_id: reg[s].body.client_id, redirect_uri: redirect, resource: `${PUBLIC_URL}/mcp` })];
  const tokens = await both(swap);

  const rpc = (s: 0 | 1, method: string, params: object): Args => ["POST", "/mcp", { jsonrpc: "2.0", id: 1, method, params }, { authorization: `Bearer ${tokens[s].body.access_token}`, "mcp-protocol-version": "2025-06-18" }];
  const tool = (name: string, args: (s: 0 | 1) => object = () => ({})) => both((s) => rpc(s, "tools/call", { name, arguments: args(s) }));
  await both((s) => rpc(s, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chat", version: "1" } }));
  await both((s) => rpc(s, "tools/list", {}));
  const [{ body: view }] = await both((s) => rpc(s, "resources/read", { uri: "ui://wattle/invoice-builder.html" }));
  expect(view.result.contents[0].text).toBe(readFileSync(`${import.meta.dirname}/../../server/dist-ui/invoice.html`, "utf8"));

  const draft = await tool("create_invoice", () => ({ seller: { name: "Saltbush", abn: "53 004 085 616" }, buyer: { name: "Harbour Cafe" }, lines: [{ description: "Espresso", quantity: 12, unitPrice: 42 }, { description: "Oat milk", quantity: 24, unitPrice: 3.2, gstFree: true }], dueInDays: 14 }));
  expect(draft[0].body.result.structuredContent.invoice).toBeTruthy();
  const finalise = (s: 0 | 1) => ({ invoiceId: draft[s].body.result.structuredContent.invoiceId });
  const refused = await tool("finalize_invoice", finalise);
  expect(refused[0].body.result.structuredContent.upgradeRequired).toBe(true);
  const link = (s: 0 | 1) => new URL(/http:\/\/localhost:8787\/billing\/upgrade[^"\\\s)]*/.exec(JSON.stringify(refused[s].body))![0]);
  await tool("start_trial");
  await tool("finalize_invoice", finalise);

  const shop = await both((s) => ["GET", link(s).pathname + link(s).search], 303);
  const page = (s: 0 | 1) => { const u = new URL(shop[s].headers.location, PUBLIC_URL); return u.pathname + u.search; };
  await both((s) => ["GET", page(s)]);
  await both((s) => ["POST", new URL(page(s), PUBLIC_URL).pathname + "/pay", new URLSearchParams(new URL(page(s), PUBLIC_URL).search)], 303);
  await both(["GET", "/billing/success"]);
  await both(["GET", "/billing/cancelled"]);
  await both(swap, 400); // a code works once; using it again ends the session
  await both((s) => rpc(s, "tools/list", {}), 401);
});

test("spend limit: the refusal, the page and the console agree", async () => {
  const [{ body: list }] = await both(["GET", `${C}/accounts`]);
  const id = list.rows.find((r: any) => r.reason === "limit_reached").id;
  const call = () => both(["POST", `${C}/call`, { accountId: id, tool: "calculate_gst", args: { amount: 110, mode: "extract" } }]);
  const stopped = await call();
  expect(stopped[0].body.data.limitReached).toBe(true);
  const link = (s: 0 | 1) => new URL(stopped[s].body.data.raiseUrl);
  await both((s) => ["GET", `${link(s).pathname}${link(s).search}&to=2500`]);
  const send = (fields: Record<string, string>, status = 200) => both((s) => ["POST", "/billing/limit", new URLSearchParams({ t: link(s).searchParams.get("t")!, ...fields })], status);
  await send({ limit: "x" }, 400);
  await send({ limit: "25" });
  expect((await call())[0].body.data.gstCents).toBe(1000);
  await send({ remove: "1" });
  await both(["GET", "/billing/limit?t=none"], 400);
  const now = await both(["GET", `${C}/accounts/${id}`]);
  await both((s) => ["POST", `${C}/accounts/${id}/limit`, { version: now[s].body.account.version, cents: 0 }]);
  await both(["POST", `${C}/accounts/${id}/limit`, { cents: -1 }], 400);
});

test("saved state comes back whole", async () => {
  const before = await web("GET", `${C}/accounts?filter=all`);
  expect(demo.changed()).toBe(true);
  const saved = demo.save();
  expect(demo.changed()).toBe(false);
  expect((await web("GET", `${C}/accounts?filter=all`)).body).toEqual(before.body); // still usable after saving
  expect(() => demo.db.prepare("INSERT INTO oauth_grants SELECT 'x', client_id, 'nobody', scope, resource, created_at, NULL FROM oauth_grants LIMIT 1").run()).toThrow();
  demo = new Demo(sql, structuredClone(saved));
  expect((await web("GET", `${C}/accounts?filter=all`)).body).toEqual(before.body);
  expect(demo.changed()).toBe(false);
});

test("live keys are refused here too, and only the server's paths are answered", async () => {
  const { loadConfig } = await import("../../server/src/config");
  expect(() => loadConfig({ STRIPE_SECRET_KEY: ["sk", "live", "x".repeat(24)].join("_") })).toThrow();
  expect(["/api/plans", "/mcp", "/billing/x", "/.well-known/x"].every(isServerPath)).toBe(true);
  expect(["/", "/mcp-commerce-kit/", "/mcp-commerce-kit/chat/", "/apis"].some(isServerPath)).toBe(false);
  await expect(fetch("https://example.com/")).rejects.toThrow("no network calls");
});
