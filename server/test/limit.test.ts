import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountIdFor, getTokens, startTestServer, type TestServer } from "./helpers.js";
import { getAccount, type Account } from "../src/accounts.js";
import { decide, signUpgradeLink } from "../src/billing/entitlements.js";
import { PLANS, callsWithin, overageCents } from "../src/billing/plans.js";
import { addRule, advanceClock, changePlan, setSpendLimit } from "../src/billing/subscriptions.js";
import { createPartner } from "../src/partners/partners.js";
import { openDb } from "../src/db.js";
import { seedIfEmpty } from "../src/gtm/seed.js";
import { accountDetail, attention } from "../src/console/accounts.js";

const DAY = 86_400_000;
let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s.close(); });

const row = (id: string) => getAccount(s.db, id)!;
async function account(email: string, plan?: "pro" | "business") {
  const { tokens } = await getTokens(s, email);
  const id = accountIdFor(s.db, email);
  if (plan) changePlan(s.db, id, undefined, plan);
  return { id, token: tokens.access_token };
}
const use = (id: string, n: number, paidBy: string | null = null) => {
  const ins = s.db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, paid_by, created_at) VALUES (?, 'calculate_gst', 'ok', 1, ?, ?)");
  s.db.transaction(() => { for (let i = 0; i < n; i++) ins.run(id, paidBy, new Date().toISOString()); })();
};
const tool = async (token: string, name: string, args: object = {}) => {
  const r = await fetch(`${s.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const t = await r.text();
  return JSON.parse(t.startsWith("{") ? t : /^data: (.*)$/m.exec(t)![1]).result as { structuredContent: any; content: { text: string }[]; isError?: boolean };
};
const gst = (token: string) => tool(token, "calculate_gst", { amount: 11, mode: "extract" });
const post = (body: Record<string, string>, headers = {}) => fetch(`${s.url}/billing/limit`, { method: "POST", body: new URLSearchParams(body), headers });
const consolePost = async (id: string, path: string, body: object) => { const r = await fetch(`${s.url}/api/console/accounts/${id}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

describe("the decision", () => {
  const acct = (plan: "pro" | "business", limit: number | null) => ({ id: "a", plan, status: "active", period_start: "2026-12-01T00:00:00Z", period_end: "2027-01-01T00:00:00Z", spend_limit_cents: limit }) as Account;
  const at = new Date("2026-12-10T00:00:00Z");
  it("serves exactly the calls the limit pays for, whatever the price per call", () => {
    for (const plan of ["pro", "business"] as const) for (const limit of [0, 1, 2, 3, 100, 499, 500, 12_345]) {
      let used = PLANS[plan].includedCalls;
      while (decide(acct(plan, limit), "gst_calculator", used, true, at).allowed) used++;
      expect(overageCents(plan, used)).toBeLessThanOrEqual(limit);
      expect(overageCents(plan, used + 1)).toBeGreaterThan(limit);
      expect(callsWithin(plan, limit)).toBe(used);
    }
  });
  it("never touches included calls, credits or accounts without a limit", () => {
    expect(decide(acct("pro", 0), "gst_calculator", 999, true, at)).toMatchObject({ allowed: true, paidBy: "included" });
    expect(decide(acct("pro", 0), "gst_calculator", 1000, true, at)).toMatchObject({ allowed: false, reason: "budget" });
    expect(decide(acct("pro", null), "gst_calculator", 90_000, true, at)).toMatchObject({ allowed: true, paidBy: "overage" });
    const credit = { id: "r", account_id: "a", kind: "calls" as const, feature: null, plan: null, amount: 5, reason: "x", starts_at: "2026-12-01T00:00:00Z", ends_at: null, revoked_at: null, created_at: "2026-12-01T00:00:00Z" };
    expect(decide(acct("pro", 0), "gst_calculator", 1000, true, at, [credit])).toMatchObject({ allowed: true, paidBy: "credit" });
  });
  it("doesn't count calls a plan at no charge paid for", () => {
    expect(decide(acct("pro", 10), "gst_calculator", 3000, true, at, [], 2000)).toMatchObject({ allowed: true, paidBy: "overage" });
    expect(decide(acct("pro", 10), "gst_calculator", 3005, true, at, [], 2000)).toMatchObject({ allowed: false, reason: "budget" });
  });
});

describe("a customer's assistant", () => {
  it("sets and lowers the limit, but only gets a link when asked to raise it", async () => {
    const { id, token } = await account("agent@limit.example", "pro");
    expect((await tool(token, "set_spend_limit", { limitAud: 5 })).structuredContent).toMatchObject({ changed: true, limitCents: 500 });
    expect((await tool(token, "set_spend_limit", { limitAud: 2 })).structuredContent.changed).toBe(true);
    const up = await tool(token, "set_spend_limit", { limitAud: 50 });
    expect(up.structuredContent).toMatchObject({ changed: false, limitCents: 200, askedCents: 5000 });
    expect(row(id).spend_limit_cents).toBe(200);
    // Opening the link changes nothing by itself.
    const page = await fetch(up.structuredContent.raiseUrl).then((r) => r.text());
    expect(page).toContain('value="50.00"');
    expect(row(id).spend_limit_cents).toBe(200);
    const by = s.db.prepare("SELECT actor, detail FROM audit_log WHERE account_id = ? AND action = 'limit' ORDER BY id").all(id);
    expect(by).toEqual([{ actor: "assistant", detail: "Spend limit set to A$5.00" }, { actor: "assistant", detail: "Spend limit A$5.00 to A$2.00" }]);
  });
  it("is stopped at the limit, also when many calls arrive together, and the invoice agrees", async () => {
    const { id, token } = await account("burst@limit.example", "pro");
    setSpendLimit(s.db, id, undefined, 10); // 5 extra calls
    use(id, 1000);
    const all = await Promise.all(Array.from({ length: 12 }, () => gst(token)));
    const stopped = all.filter((r) => r.structuredContent.limitReached);
    expect(stopped).toHaveLength(7);
    expect(stopped[0].isError).toBeFalsy();
    expect(stopped[0].structuredContent).toMatchObject({ upgradeRequired: false, reason: "budget", limitCents: 10, spentCents: 10, resetsAt: row(id).period_end });
    expect(stopped[0].content[0].text).toContain("Only they can raise it");
    expect((await tool(token, "account_status")).structuredContent.extraCalls).toEqual({ spentCents: 10, limitCents: 10, charged: true });
    expect(s.db.prepare("SELECT outcome, COUNT(*) AS n FROM request_log WHERE account_id = ? AND tool = 'calculate_gst' GROUP BY outcome ORDER BY outcome").all(id)).toEqual([{ outcome: "budget", n: 7 }, { outcome: "ok", n: 5 }]);
    // Not a sales moment.
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM funnel_events WHERE account_id = ? AND type = 'upgrade_prompt'").get(id)).toEqual({ n: 0 });
    // The next period starts from zero, and the invoice carries exactly the limit.
    advanceClock(s.db, id, undefined, new Date(Date.now() + 32 * DAY));
    expect(s.db.prepare("SELECT total_cents FROM billing_invoices WHERE account_id = ? AND kind = 'renewal'").get(id)).toEqual({ total_cents: 2910 });
    expect((await gst(token)).structuredContent.gstCents).toBe(100);
  });
  it("can set a limit before paying, and it holds from the first paid period", async () => {
    const { id, token } = await account("ahead@limit.example");
    expect((await tool(token, "set_spend_limit", { limitAud: 0 })).content[0].text).toContain("counts from the first paid period");
    changePlan(s.db, id, undefined, "pro");
    use(id, 1000);
    expect((await gst(token)).structuredContent).toMatchObject({ limitReached: true });
  });
  it("has no such tool with a read-only session", async () => {
    const { tokens } = await getTokens(s, "ro@limit.example", "wattle:read");
    const r = await tool(tokens.access_token, "set_spend_limit", { limitAud: 0 });
    expect(r?.structuredContent).toBeUndefined();
    expect(row(accountIdFor(s.db, "ro@limit.example")).spend_limit_cents).toBeNull();
  });
  it("isn't offered to a reseller's client, whose calls the reseller pays for", async () => {
    const { apiKey } = createPartner(s.db, { name: "Gamma", model: "reseller" });
    await fetch(`${s.url}/partner/v1/clients`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ email: "client@limit.example", businessName: "C", plan: "pro" }) });
    const { id, token } = await account("client@limit.example");
    expect((await tool(token, "set_spend_limit", { limitAud: 1 })).content[0].text).toContain("Gamma pays");
    expect((await tool(token, "account_status")).structuredContent.extraCalls).toBeNull();
    expect((await consolePost(id, "limit", { cents: 100 })).status).toBe(409);
  });
});

describe("the page where a person raises it", () => {
  it("raises, removes, refuses nonsense, and is good for nothing else", async () => {
    const { id, token } = await account("person@limit.example", "pro");
    setSpendLimit(s.db, id, undefined, 0);
    use(id, 1000);
    const url = new URL((await gst(token)).structuredContent.raiseUrl), t = url.searchParams.get("t")!;
    for (const limit of ["", "abc", "-1", "1e3", "5.001", "10001"]) expect((await post({ t, limit })).status, limit).toBe(400);
    expect(row(id).spend_limit_cents).toBe(0);
    // What was typed stays in the field, escaped.
    expect(await post({ t, limit: '"><b>' }).then((r) => r.text())).toContain('value="&quot;&gt;&lt;b&gt;"');
    expect((await post({ t, limit: "12.50" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ t, limit: "12.50" })).status).toBe(200);
    expect(row(id).spend_limit_cents).toBe(1250);
    expect((await gst(token)).structuredContent.gstCents).toBe(100);
    expect((await post({ t, limit: "12.50" })).status).toBe(200); // a double click
    expect((await post({ t, remove: "1" })).status).toBe(200);
    expect(row(id).spend_limit_cents).toBeNull();
    // Neither link works in the other's place, and a changed one is refused.
    expect((await fetch(`${s.url}/billing/upgrade?t=${t}`)).status).toBe(400);
    expect((await post({ t: signUpgradeLink(s.cfg.linkSecret, id, "pro"), limit: "9" })).status).toBe(400);
    expect((await post({ t: t.replace(id, "acct_other"), limit: "9" })).status).toBe(400);
  });
});

describe("the console", () => {
  it("shows what is left and when it runs out, and can undo", async () => {
    const { id } = await account("ops@limit.example", "pro");
    const start = new Date(Date.now() - 10 * DAY).toISOString();
    s.db.prepare("UPDATE accounts SET period_start = ?, period_end = ?, anchor_day = NULL WHERE id = ?").run(start, new Date(Date.now() + 20 * DAY).toISOString(), id);
    use(id, 1100); // 110 a day
    const { body } = await consolePost(id, "limit", { version: row(id).version, cents: 640 }); // room for 220 more
    expect(body.spend).toMatchObject({ spentCents: 200, limitCents: 640, reached: false, projectedCents: 640 });
    expect(Math.abs(Date.parse(body.spend.reachedAt) - (Date.now() + 2 * DAY))).toBeLessThan(DAY / 10);
    expect(body.steps[0].invoice.totalCents).toBe(2900 + 640);
    expect((await consolePost(id, "limit", { version: 0, cents: 1 })).status).toBe(409);
    const undone = await consolePost(id, "undo", { auditId: body.activity.find((x: any) => x.undo).undo });
    expect(undone.body.spend.limitCents).toBeNull();
    addRule(s.db, id, undefined, { kind: "calls", amount: 50, reason: "Goodwill" });
    setSpendLimit(s.db, id, undefined, 200);
    expect(accountDetail(s.db, id)!.spend!.reached).toBe(false); // the credit is spent first
  });
  it("puts customers who are stopped, or nearly, on the list", () => {
    const db = openDb(":memory:");
    seedIfEmpty(db, new Date());
    const why = attention(db).map((r) => r.reason);
    expect(why).toContain("limit_reached");
    expect(why).toContain("near_limit");
    expect((db.prepare("SELECT COUNT(*) AS n FROM request_log WHERE outcome = 'budget'").get() as { n: number }).n).toBeGreaterThanOrEqual(3);
  });
});
