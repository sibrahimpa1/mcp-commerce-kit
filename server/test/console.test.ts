import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountIdFor, getTokens, startTestServer, type TestServer } from "./helpers.js";
import { getAccount } from "../src/accounts.js";
import { DemoBilling, StripeBilling, flushUsage } from "../src/billing/stripe.js";
import { advanceDue } from "../src/billing/subscriptions.js";
import { reconcile } from "../src/billing/reconcile.js";
import { foldOldUsage } from "../src/billing/metering.js";
import { callsUsed } from "../src/accounts.js";
import { pruneRequests, redact } from "../src/console/requests.js";
import { csvRow } from "../src/http.js";
import { openDb } from "../src/db.js";
import { seedIfEmpty } from "../src/gtm/seed.js";
import { listAccounts, accountDetail } from "../src/console/accounts.js";

const DAY = 86_400_000;
let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s.close(); });

const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST", headers: Record<string, string> = {}) => {
  const res = await fetch(`${s.url}/api/console${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) });
  return { status: res.status, body: await res.json() };
};
async function account(email: string) { const { tokens } = await getTokens(s, email); return { id: accountIdFor(s.db, email), token: tokens.access_token }; }
const abn = { abn: "51 824 753 556" };
const call = (accountId: string, tool: string, args: unknown) => api("/call", { accountId, tool, args });
const row = (id: string) => getAccount(s.db, id)!;
const invoices = (id: string) => s.db.prepare("SELECT kind, status, total_cents FROM billing_invoices WHERE account_id = ? ORDER BY id").all(id) as { kind: string; status: string; total_cents: number }[];

describe("account changes", () => {
  it("rejects a change made on a stale view", async () => {
    const { id } = await account("stale@x.example");
    const v = row(id).version;
    expect((await api(`/accounts/${id}/plan`, { version: v, plan: "pro" })).status).toBe(200);
    const again = await api(`/accounts/${id}/plan`, { version: v, plan: "business" });
    expect(again.status).toBe(409);
    expect(row(id).plan).toBe("pro");
  });
  it("undoes the latest change completely, and only that one", async () => {
    const { id } = await account("undo@x.example");
    const started = (await api(`/accounts/${id}/plan`, { plan: "pro" })).body;
    const first = started.activity.find((e: { undo: number | null }) => e.undo).undo;
    const after = (await api(`/accounts/${id}/rules`, { kind: "feature", feature: "abn_bulk", reason: "Trying it out", days: 7 })).body;
    expect((await api(`/accounts/${id}/undo`, { auditId: first })).status).toBe(409);
    const second = after.activity.find((e: { undo: number | null }) => e.undo).undo;
    const undone = (await api(`/accounts/${id}/undo`, { auditId: second })).body;
    expect(undone.access.features.abn_bulk.allowed).toBe(false);
    expect(undone.account.plan).toBe("pro");
    expect((await api(`/accounts/${id}/undo`, { auditId: second })).status).toBe(409);
  });
  it("takes the subscription, its invoice and this month's revenue back on undo", async () => {
    const { id } = await account("undostart@x.example");
    const started = (await api(`/accounts/${id}/plan`, { plan: "pro" })).body;
    const mrr = () => (s.db.prepare("SELECT COALESCE(SUM(mrr_cents), 0) AS n FROM revenue_months WHERE account_id = ?").get(id) as { n: number }).n;
    expect(mrr()).toBeGreaterThan(0);
    await api(`/accounts/${id}/undo`, { auditId: started.activity.find((e: { undo: number | null }) => e.undo).undo });
    expect(row(id)).toMatchObject({ plan: "free", status: "free" });
    expect(invoices(id)).toMatchObject([{ status: "void" }]);
    expect(mrr()).toBe(0);
  });
  it("won't change the plan while a payment is overdue, and a new card settles it", async () => {
    const { id } = await account("overdue@x.example");
    await api(`/accounts/${id}/plan`, { plan: "pro" });
    s.db.prepare("UPDATE accounts SET card = 'declined', period_end = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), id);
    advanceDue(s.db, true);
    expect(row(id).status).toBe("past_due");
    expect(invoices(id).at(-1)!.status).toBe("open");
    expect((await api(`/accounts/${id}/plan`, { plan: "business" })).status).toBe(409);
    await api(`/accounts/${id}/card`, { card: "ok" });
    expect(row(id).status).toBe("active");
    expect(invoices(id).at(-1)!.status).toBe("paid");
  });
  it("renews once however often the worker runs", async () => {
    const { id } = await account("worker@x.example");
    await api(`/accounts/${id}/plan`, { plan: "pro" });
    s.db.prepare("UPDATE accounts SET period_end = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), id);
    advanceDue(s.db, true); advanceDue(s.db, true);
    expect(invoices(id).map((i) => i.kind)).toEqual(["start", "renewal"]);
  });
  it("leaves subscriptions to Stripe outside demo mode, but still ends trials", async () => {
    const { id } = await account("local@x.example");
    s.db.prepare("UPDATE accounts SET status = 'active', plan = 'pro', period_end = ? WHERE id = ?").run(new Date(Date.now() - DAY).toISOString(), id);
    const t = (await account("trialend@x.example")).id;
    s.db.prepare("UPDATE accounts SET status = 'trialing', plan = 'pro', trial_ends_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), t);
    advanceDue(s.db, false);
    expect(invoices(id)).toEqual([]);
    expect(row(t).status).toBe("free");
  });
  it("validates rules", async () => {
    const { id } = await account("rules@x.example");
    for (const bad of [{ kind: "calls", reason: "no amount" }, { kind: "feature", feature: "nope", reason: "unknown" }, { kind: "calls", amount: 5, reason: "" }, { kind: "calls", amount: -5, reason: "negative" }]) expect((await api(`/accounts/${id}/rules`, bad)).status).toBe(400);
    expect((await api("/accounts/acct_none/rules", { kind: "calls", amount: 5, reason: "missing" })).status).toBe(404);
  });
});

describe("test clock", () => {
  it("runs the real lifecycle forward and puts everything back on reset", async () => {
    const { id } = await account("clock@x.example");
    await api(`/accounts/${id}/plan`, { plan: "pro" });
    await api(`/accounts/${id}/rules`, { kind: "calls", amount: 20, reason: "Goodwill" });
    const before = row(id);
    const count = (t: string) => (s.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE account_id = ?`).get(id) as { n: number }).n;
    const books = JSON.stringify(s.db.prepare("SELECT * FROM revenue_months WHERE account_id = ?").all(id));
    const was = { inv: count("billing_invoices"), use: count("usage_events"), rules: count("entitlement_rules") };

    await api(`/accounts/${id}/card`, { card: "declined" });
    const to = new Date(Date.now() + 34 * DAY).toISOString();
    const moved = (await api(`/accounts/${id}/clock`, { to })).body;
    expect(moved.account).toMatchObject({ status: "past_due", now: to });
    expect((await call(id, "check_abn", abn)).body.isError).toBe(false);
    expect((s.db.prepare("SELECT billable FROM usage_events WHERE account_id = ? ORDER BY id DESC LIMIT 1").get(id) as { billable: number }).billable).toBe(0);
    await api(`/accounts/${id}/rules`, { kind: "feature", feature: "abn_bulk", reason: "Under the clock" });
    const ended = (await api(`/accounts/${id}/clock`, { to: new Date(Date.now() + 60 * DAY).toISOString() })).body;
    expect(ended.account).toMatchObject({ status: "canceled", plan: "free" });
    expect(JSON.stringify(s.db.prepare("SELECT * FROM revenue_months WHERE account_id = ?").all(id))).toBe(books);

    await api(`/accounts/${id}/clock`, {}, "DELETE");
    const { version: _v, card, ...now } = row(id);
    const { version: _w, card: _c, ...then } = before;
    expect(card).toBe("declined"); // set before the clock started
    expect(now).toEqual(then);
    expect({ inv: count("billing_invoices"), use: count("usage_events"), rules: count("entitlement_rules") }).toEqual(was);
  });
  it("only moves forward, and the worker leaves clocked accounts alone", async () => {
    const { id } = await account("fwd@x.example");
    await api(`/accounts/${id}/plan`, { plan: "pro" });
    await api(`/accounts/${id}/clock`, { to: new Date(Date.now() + 5 * DAY).toISOString() });
    expect((await api(`/accounts/${id}/clock`, { to: new Date().toISOString() })).status).toBe(409);
    s.db.prepare("UPDATE accounts SET period_end = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), id);
    const n = invoices(id).length;
    advanceDue(s.db, true);
    expect(invoices(id)).toHaveLength(n);
  });
});

describe("requests", () => {
  it("logs calls with the decision behind them, without the caller's data", async () => {
    const { id } = await account("log@x.example");
    const r = (await call(id, "check_abns_bulk", { abns: [abn.abn] })).body;
    const d = (await api(`/requests/${r.requestId}`)).body;
    expect(d).toMatchObject({ outcome: "gated", tool: "check_abns_bulk", accountId: id, trace: { feature: "abn_bulk", decision: { allowed: false, requiredPlan: "business" } } });
    expect(JSON.stringify(d)).not.toContain(abn.abn);
    expect(d.whatIf.map((w: { plan: string; decision: { allowed: boolean } }) => [w.plan, w.decision.allowed])).toEqual([["free", false], ["pro", false], ["business", true]]);
  });
  it("marks a tool failure as an error and an unknown token as denied", async () => {
    const { id } = await account("fails@x.example");
    const r = (await call(id, "finalize_invoice", { invoiceId: "inv_none" })).body;
    expect((await api(`/requests/${r.requestId}`)).body.outcome).toMatch(/error|gated/);
    await fetch(`${s.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer nope" }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    expect((await api("/requests?outcome=denied")).body.rows[0]).toMatchObject({ status: 401, accountId: null });
  });
  it("pages forward from a cursor", async () => {
    const { id } = await account("poll@x.example");
    await call(id, "check_abn", abn);
    const last = (await api("/requests")).body.rows[0].id;
    expect((await api(`/requests?after=${last}`)).body.rows).toEqual([]);
    await call(id, "check_abn", abn);
    expect((await api(`/requests?after=${last}&account=${id}`)).body.rows).toHaveLength(1);
  });
  it("leaves no usable token behind after a test call", async () => {
    const { id } = await account("tokenless@x.example");
    await call(id, "check_abn", abn);
    expect(s.db.prepare("SELECT 1 FROM tokens WHERE client_id = 'wattle-console'").get()).toBeUndefined();
  });
  it("keeps two weeks", () => {
    s.db.prepare("INSERT INTO request_log (at, method, outcome, status, duration_ms) VALUES (?, 'old', 'ok', 200, 1)").run(new Date(Date.now() - 15 * DAY).toISOString());
    pruneRequests(s.db);
    expect(s.db.prepare("SELECT 1 FROM request_log WHERE method = 'old'").get()).toBeUndefined();
  });
  it("reduces arguments to their shape", () => {
    expect(redact({ buyer: { name: "Jo Citizen", abn: "123" }, amount: 12.5, mode: "extract", abns: ["1", "2", "3"] })).toEqual({ buyer: { name: "string(10)", abn: "string(3)" }, amount: "number", mode: "extract", abns: ["string(1)", "2 more"] });
  });
});

describe("credits", () => {
  it("pays for calls past the cap without touching the allowance count", async () => {
    const { id } = await account("credit@x.example");
    s.db.prepare("INSERT INTO usage_daily (account_id, day, calls) VALUES (?, ?, 50)").run(id, new Date().toISOString().slice(0, 10));
    expect((await call(id, "check_abn", abn)).body.data.upgradeRequired).toBe(true);
    await api(`/accounts/${id}/rules`, { kind: "calls", amount: 1, reason: "One more" });
    expect((await call(id, "check_abn", abn)).body.data.upgradeRequired).toBeUndefined();
    expect(callsUsed(s.db, row(id))).toBe(50);
    expect((await call(id, "check_abn", abn)).body.data.upgradeRequired).toBe(true);
  });
});

describe("sessions", () => {
  it("ends every session of an account at once", async () => {
    const { id, token } = await account("sessions@x.example");
    const list = () => fetch(`${s.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }).then((r) => r.status);
    expect(await list()).toBe(200);
    const d = (await api(`/accounts/${id}/grants/revoke`, {})).body;
    expect(d.grants.every((g: { revoked_at: string | null }) => g.revoked_at)).toBe(true);
    expect(await list()).toBe(401);
  });
});

describe("deliveries", () => {
  it("replays a failed delivery, and a second replay changes nothing", async () => {
    const { id } = await account("replay@x.example");
    s.db.exec("CREATE TRIGGER boom BEFORE UPDATE OF stripe_event_at ON accounts BEGIN SELECT RAISE(ABORT, 'x'); END");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await api("/deliveries/test", { accountId: id, type: "customer.subscription.updated", plan: "business" });
    quiet.mockRestore();
    s.db.exec("DROP TRIGGER boom");
    const failed = (await api("/deliveries?outcome=failed")).body.rows[0];
    expect(row(id).plan).toBe("free");
    await api(`/deliveries/${failed.id}/replay`, {});
    expect(row(id).plan).toBe("business");
    await api(`/deliveries/${failed.id}/replay`, {});
    expect((await api(`/deliveries/${failed.id}`)).body.attempts.map((a: { outcome: string }) => a.outcome)).toEqual(["failed", "applied", "duplicate"]);
  });
  it("shows a wrong signature and a double send for what they are", async () => {
    const { id } = await account("faults@x.example");
    await api("/deliveries/test", { accountId: id, type: "customer.subscription.updated", fault: "signature" });
    expect(row(id).status).toBe("free");
    expect((await api("/deliveries")).body.rows[0].outcome).toBe("rejected");
    await api("/deliveries/test", { accountId: id, type: "invoice.paid", fault: "twice" });
    expect((await api("/deliveries")).body.rows.slice(0, 2).map((d: { outcome: string }) => d.outcome)).toEqual(["duplicate", expect.stringMatching(/applied|ignored/)]);
  });
});

describe("meter reconciliation", () => {
  const month = new Date().toISOString().slice(0, 7);
  async function paying(email: string, calls: number) {
    const { id } = await account(email);
    await api(`/accounts/${id}/plan`, { plan: "pro" });
    const ins = s.db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, created_at) VALUES (?, 'check_abn', 'ok', 1, ?)");
    for (let i = 0; i < calls; i++) ins.run(id, new Date().toISOString());
    return id;
  }
  const mine = async (id: string) => (await reconcile(s.db, s.billing, month)).findings.filter((f) => f.accountId === id);
  const demo = () => s.billing as DemoBilling;

  it("agrees when everything arrived", async () => {
    const id = await paying("clean@x.example", 5);
    await flushUsage(s.db, s.billing);
    expect(await mine(id)).toEqual([]);
  });
  it("finds usage that was acknowledged but never recorded, prices it, and resends it once", async () => {
    await flushUsage(s.db, s.billing);
    const id = await paying("lost@x.example", 1100);
    demo().fault = "lost";
    await flushUsage(s.db, s.billing);
    const [f] = await mine(id);
    expect(f).toMatchObject({ cause: "missing", ours: 1100, theirs: 0, fix: "send" });
    expect(f.impactCents).toBeGreaterThan(0);
    expect((await api("/metering/fix", { month, keys: [f.key] })).body.fixed).toEqual([f.key]);
    expect((await api("/metering/fix", { month, keys: [f.key] })).body.skipped).toEqual([f.key]);
    expect(await mine(id)).toEqual([]);
  });
  it("doesn't bill twice when the answer to a send got lost", async () => {
    await flushUsage(s.db, s.billing);
    const id = await paying("timeout@x.example", 7);
    demo().fault = "timeout";
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await flushUsage(s.db, s.billing);
    quiet.mockRestore();
    const [f] = await mine(id);
    expect(f).toMatchObject({ cause: "waiting", theirs: 7 });
    await api("/metering/fix", { month, keys: [f.key] });
    expect(await mine(id)).toEqual([]);
    expect((s.db.prepare("SELECT SUM(calls) AS n FROM demo_meter_events WHERE account_id = ?").get(id) as { n: number }).n).toBe(7);
  });
  it("cancels a fresh double, and gives money back for an old one", async () => {
    const id = await paying("double@x.example", 1005);
    await flushUsage(s.db, s.billing);
    const put = (key: string, ageH: number) => s.db.prepare("INSERT INTO demo_meter_events (identifier, account_id, calls, used_at, received_at) VALUES (?, ?, 100, ?, ?)").run(key, id, new Date().toISOString(), new Date(Date.now() - ageH * 3_600_000).toISOString());
    put("fresh", 1);
    expect(await mine(id)).toMatchObject([{ cause: "extra", fix: "cancel" }]);
    await api("/metering/fix", { month, keys: ["fresh"] });
    expect(row(id).balance_cents).toBe(0);
    put("old", 30);
    const [f] = await mine(id);
    expect(f).toMatchObject({ fix: "credit" });
    expect(f.impactCents).toBeLessThan(0);
    await api("/metering/fix", { month, keys: ["old"] });
    expect(row(id).balance_cents).toBeGreaterThan(0);
    expect(await mine(id)).toEqual([]);
  });
  it("prices several findings on one account so that they add up", async () => {
    await flushUsage(s.db, s.billing);
    const id = await paying("mixed@x.example", 1200);
    demo().fault = "lost";
    await flushUsage(s.db, s.billing);
    s.db.prepare("INSERT INTO demo_meter_events (identifier, account_id, calls, used_at, received_at) VALUES ('mixed-extra', ?, 1100, ?, ?)").run(id, new Date().toISOString(), new Date().toISOString());
    const found = await mine(id);
    const only = async (keep: string) => { await api("/metering/fix", { month, keys: found.filter((f) => f.key !== keep).map((f) => f.key) }); return mine(id); };
    expect(found).toHaveLength(2);
    // Meter 1,100 against 1,200 of ours: 100 calls above the allowance are unbilled, ex GST.
    expect(found.reduce((n, f) => n + f.impactCents, 0)).toBe(Math.round((100 * 2 * 10) / 11));
    expect(await only("mixed-extra")).toMatchObject([{ key: "mixed-extra", cause: "extra" }]);
  });
  it("compares totals with Stripe when a key is set", async () => {
    const stub = { mode: "stripe", meterTotal: async () => 3 } as unknown as StripeBilling;
    const db = openDb(":memory:");
    db.prepare("INSERT INTO accounts (id, email, plan, status, period_start, created_at, stripe_customer_id) VALUES ('a', 'a@x.example', 'pro', 'active', '2026-01-01', '2026-01-01', 'cus')").run();
    db.prepare("INSERT INTO meter_batches (id, account_id, day, usage_at, calls, state, next_attempt_at, created_at) VALUES ('b', 'a', ?, ?, 5, 'sent', '', '')").run(`${month}-01`, `${month}-01T00:00:00.000Z`);
    expect((await reconcile(db, stub, month)).findings).toMatchObject([{ cause: "unexplained", ours: 5, theirs: 3, fix: null }]);
  });
  it("folds old usage without changing any total", () => {
    const id = "acct_fold";
    s.db.prepare("INSERT INTO accounts (id, email, period_start, created_at) VALUES (?, 'fold@x.example', '2026-01-01', '2026-01-01')").run(id);
    const old = "2026-02-03T10:00:00.000Z";
    for (const b of [0, 0, 1]) s.db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, reported, created_at) VALUES (?, 't', 'ok', ?, 0, ?)").run(id, b, old);
    const n = () => callsUsed(s.db, row(id), new Date("2026-02-20T00:00:00Z"));
    expect(n()).toBe(3);
    foldOldUsage(s.db); foldOldUsage(s.db);
    expect(n()).toBe(3);
    expect(s.db.prepare("SELECT billable FROM usage_events WHERE account_id = ?").all(id)).toEqual([{ billable: 1 }]); // still to be reported
  });
});

describe("operator access", () => {
  it("trades the key for a cookie the page can't read, and refuses without it", async () => {
    const key = "k".repeat(32);
    const p = await startTestServer({ ADMIN_API_KEY: key });
    const get = (headers: Record<string, string> = {}) => fetch(`${p.url}/api/console/accounts`, { headers }).then((r) => r.status);
    expect(await get()).toBe(401);
    expect(await get({ "x-admin-key": key })).toBe(200);
    const login = (k: string) => fetch(`${p.url}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: k }) });
    expect((await login("wrong")).status).toBe(401);
    const cookie = (await login(key)).headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly; SameSite=Strict/);
    const value = cookie.split(";")[0];
    expect(await get({ cookie: value })).toBe(200);
    expect(await get({ cookie: value.replace(/=\d+/, "=9999999999") })).toBe(401);
    await p.close();
  });
  it("refuses changes sent from another site", async () => {
    const { id } = await account("csrf@x.example");
    expect((await api(`/accounts/${id}/plan`, { plan: "pro" }, "POST", { origin: "https://evil.example" })).status).toBe(403);
    expect(row(id).plan).toBe("free");
  });
});

describe("demo data", () => {
  it("is consistent with itself and has something in every state", async () => {
    const db = openDb(":memory:");
    seedIfEmpty(db);
    const list = listAccounts(db, { filter: "attention", search: "", offset: 0 });
    for (const reason of ["token_reuse", "past_due", "canceling", "near_cap"]) expect(list.rows.some((r) => r.reason === reason), reason).toBe(true);
    for (const r of list.rows) {
      const d = accountDetail(db, r.id)!;
      expect(Date.parse(d.usage.end)).toBeGreaterThan(Date.parse(d.usage.start));
      expect(d.past.every((x, i) => i === 0 || x.from === d.past[i - 1].to)).toBe(true);
      if (r.reason !== "past_due") continue;
      const bills = d.invoices as unknown as { status: string; created_at: string }[];
      expect(bills[0].status).toBe("open");
      const gaps = bills.slice(1).map((b, i) => Date.parse(bills[i].created_at) - Date.parse(b.created_at));
      expect(gaps.length).toBeGreaterThan(0);
      for (const g of gaps) { expect(g).toBeGreaterThanOrEqual(28 * DAY); expect(g).toBeLessThanOrEqual(31 * DAY); }
    }
    const rec = await reconcile(db, new DemoBilling("http://localhost", "x".repeat(32), db), new Date().toISOString().slice(0, 7));
    expect(rec.ours).toBeGreaterThan(0);
    expect(seedIfEmpty(db)).toBeNull();
  });
  it("has overdue accounts on any date, and tells a reseller client's own rate", () => {
    for (const at of ["2027-01-01T00:01:00Z", "2027-03-01T10:00:00Z", "2027-07-31T23:59:00Z"]) {
      const db = openDb(":memory:"), now = new Date(at);
      seedIfEmpty(db, now);
      expect(db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE status = 'past_due' AND grace_ends_at > ?").get(now.toISOString()), at).toEqual({ n: 4 });
      const client = db.prepare("SELECT a.id FROM accounts a JOIN partners p ON p.id = a.partner_id WHERE p.model = 'reseller' LIMIT 1").get() as { id: string };
      const direct = db.prepare("SELECT id FROM accounts WHERE partner_id IS NULL LIMIT 1").get() as { id: string };
      expect([accountDetail(db, client.id)!.rate, accountDetail(db, direct.id)!.rate]).toEqual([0.7, 1]);
    }
  });
  it("disagrees with the meter in the same few places whatever the date", async () => {
    for (const at of ["2027-01-01T00:01:00Z", "2027-02-28T10:00:00Z", "2027-07-31T23:59:00Z"]) {
      const db = openDb(":memory:"), now = new Date(at);
      seedIfEmpty(db, now);
      const rec = await reconcile(db, new DemoBilling("http://localhost", "x".repeat(32), db), at.slice(0, 7), now);
      expect(rec.findings.length, at).toBeGreaterThan(0);
      expect(rec.findings.length, at).toBeLessThanOrEqual(6);
    }
  });
  it("finds accounts by name with wildcards taken literally", () => {
    expect(listAccounts(s.db, { filter: "all", search: "%", offset: 0 }).rows).toEqual([]);
  });
});

it("disarms spreadsheet formulas in exports", () => {
  expect(csvRow(["=1+1", "-5", -5, 'a "b", c', "@x"])).toBe(`'=1+1,-5,-5,"a ""b"", c",'@x`);
});

it("declines the optional server-push stream the way the MCP transport asks for", async () => {
  // Stateless server: nothing to push. Clients try GET once, read 405 as "no stream" and carry on with POST.
  const { token } = await account("stream@x.example");
  const res = await fetch(`${s.url}/mcp`, { headers: { accept: "text/event-stream", authorization: `Bearer ${token}` } });
  expect([res.status, res.headers.get("allow")]).toEqual([405, "POST"]);
});
