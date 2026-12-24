import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountIdFor, getTokens, startTestServer, type TestServer } from "./helpers.js";
import { addMonths, getAccount, hasFunnelEvent, monthKey } from "../src/accounts.js";
import { signUpgradeLink } from "../src/billing/entitlements.js";
import { flushUsage, signPayload } from "../src/billing/stripe.js";
import { rollUpMonth } from "../src/billing/metering.js";
import { addBalance, addRule, advanceClock, changePlan, resetClock, setCancel, setCard } from "../src/billing/subscriptions.js";
import { createPartner } from "../src/partners/partners.js";
import { overview } from "../src/gtm/metrics.js";
import { priceLine, dollarsToCents } from "../src/domain/gst.js";
import { buildInvoice, localDate } from "../src/domain/invoice.js";
import { parseAmount, reprice, unitText } from "../ui/invoice/lines.js";
import type { PlanId } from "../src/billing/plans.js";

const DAY = 86_400_000;
let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s.close(); });

const row = (id: string) => getAccount(s.db, id)!;
async function account(email: string) { const { tokens } = await getTokens(s, email); return { id: accountIdFor(s.db, email), token: tokens.access_token }; }
async function paying(email: string, plan: PlanId = "pro") { const a = await account(email); changePlan(s.db, a.id, undefined, plan); return a; }
const invoices = (id: string) => s.db.prepare("SELECT kind, status, total_cents FROM billing_invoices WHERE account_id = ? ORDER BY id").all(id) as { kind: string; status: string; total_cents: number }[];
const use = (id: string, n: number) => { const ins = s.db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, created_at) VALUES (?, 'calculate_gst', 'ok', 1, ?)"); s.db.transaction(() => { for (let i = 0; i < n; i++) ins.run(id, new Date().toISOString()); })(); };
const detail = (id: string) => fetch(`${s.url}/api/console/accounts/${id}`).then((r) => r.json());
const call = async (accountId: string, tool: string, args: object = {}) => (await fetch(`${s.url}/api/console/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accountId, tool, args }) })).json();
/** Open an upgrade link and return where it leads. */
const openLink = async (id: string, plan: PlanId) => {
  const r = await fetch(`${s.url}/billing/upgrade?t=${signUpgradeLink(s.cfg.linkSecret, id, plan)}`, { redirect: "manual" });
  const to = r.headers.get("location");
  return { status: r.status, to, html: to ? await fetch(to).then((x) => x.text()) : await r.text() };
};
/** Send the checkout form exactly as the page has it. */
const pay = (url: string, html: string) => fetch(`${url}/pay`, { method: "POST", redirect: "manual", body: new URLSearchParams([...html.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]])) });
let n = 0;
const hook = async (type: string, object: object, created = Math.floor(Date.now() / 1000)) => {
  const payload = JSON.stringify({ id: `evt_edge${++n}`, object: "event", type, created, livemode: false, data: { object } });
  return (await fetch(`${s.url}/billing/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": signPayload(payload, s.cfg.stripeWebhookSecret) }, body: payload })).json();
};
const sub = (id: string, accountId: string, status: string, plan = "pro", extra = {}) => ({ id, customer: `cus_${accountId}`, status, metadata: { account_id: accountId, plan }, ...extra });

describe("checkout link", () => {
  it("lets a customer with an overdue invoice pay it", async () => {
    const { id } = await paying("late@edge.example");
    setCard(s.db, id, undefined, "declined");
    advanceClock(s.db, id, undefined, new Date(Date.now() + 32 * DAY));
    s.db.prepare("UPDATE accounts SET test_clock = NULL, clock_snapshot = NULL, grace_ends_at = ? WHERE id = ?").run(new Date(Date.now() + 5 * DAY).toISOString(), id);
    expect(row(id).status).toBe("past_due");
    const page = await openLink(id, "pro");
    expect(page.to).toContain("/billing/demo-checkout/");
    expect(page.html).toContain("Pay A$29.00");
    await pay(page.to!, page.html);
    expect(row(id)).toMatchObject({ status: "active", plan: "pro", card: "ok", grace_ends_at: null });
    expect(invoices(id).map((i) => i.status)).toEqual(["paid", "paid"]);
  });
  it("prorates an upgrade for someone who already pays, and keeps their renewal date", async () => {
    const { id } = await paying("half@edge.example");
    const start = new Date(Date.now() - 15 * DAY), end = addMonths(start, 1);
    s.db.prepare("UPDATE accounts SET period_start = ?, period_end = ?, anchor_day = ? WHERE id = ?").run(start.toISOString(), end.toISOString(), start.getUTCDate(), id);
    const before = row(id);
    const page = await openLink(id, "business");
    expect(page.html).not.toContain("Pay A$79.00");
    await pay(page.to!, page.html);
    expect(row(id)).toMatchObject({ plan: "business", status: "active", period_start: before.period_start, period_end: before.period_end, stripe_subscription_id: before.stripe_subscription_id });
    const last = invoices(id).at(-1)!;
    expect(last.kind).toBe("change");
    expect(last.total_cents).toBeGreaterThan(2000);
    expect(last.total_cents).toBeLessThan(3000);
  });
  it("doesn't sell Pro to a Business customer", async () => {
    const { id } = await paying("big@edge.example", "business");
    const page = await openLink(id, "pro");
    expect(page.to).toBeNull();
    expect(page.html).toContain("You already have Business");
    expect(row(id).plan).toBe("business");
  });
  it("charges once when two checkout tabs are open", async () => {
    const { id } = await account("tabs@edge.example");
    const a = await openLink(id, "pro"), b = await openLink(id, "pro");
    await pay(a.to!, a.html);
    const second = await pay(b.to!, b.html);
    expect(second.status).toBe(409);
    expect(await second.text()).toContain("You already have Pro");
    expect(invoices(id)).toHaveLength(1);
  });
  it("shows the new amount instead of charging it when another tab changed the plan", async () => {
    const { id } = await account("tabs2@edge.example");
    const pro = await openLink(id, "pro"), business = await openLink(id, "business");
    await pay(pro.to!, pro.html);
    const r = await pay(business.to!, business.html);
    expect(r.status).toBe(409);
    expect(row(id).plan).toBe("pro");
    const again = await fetch(business.to!).then((x) => x.text());
    expect(again).toContain("Unused Pro");
    await pay(business.to!, again);
    expect(row(id).plan).toBe("business");
  });
  it("puts the payment on the account's invoices and accepts the new card", async () => {
    const { id } = await account("first@edge.example");
    s.db.prepare("UPDATE accounts SET card = 'declined' WHERE id = ?").run(id);
    const page = await openLink(id, "pro");
    await pay(page.to!, page.html);
    expect(invoices(id)).toEqual([{ kind: "start", status: "paid", total_cents: 2900 }]);
    expect(row(id).card).toBe("ok");
  });
  it("takes no money for an account on a test clock, where a reset would lose it", async () => {
    const { id } = await account("clock@edge.example");
    const early = await openLink(id, "pro");
    advanceClock(s.db, id, undefined, new Date(Date.now() + 5 * DAY));
    expect((await openLink(id, "pro")).to).toBeNull();
    expect((await pay(early.to!, early.html)).status).toBe(409);
    resetClock(s.db, id, undefined);
    expect(row(id).status).toBe("free");
    expect((await pay(early.to!, early.html)).status).toBe(303);
  });
  it("sends a reseller's client to the reseller, under the reseller's name", async () => {
    const { partner, apiKey } = createPartner(s.db, { name: "Acme <AI>", model: "reseller", whiteLabelName: "Acme Books" });
    await fetch(`${s.url}/partner/v1/clients`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ email: "c1@edge.example", businessName: "C1", plan: "free" }) });
    const id = accountIdFor(s.db, "c1@edge.example");
    const page = await openLink(id, "pro");
    expect(page.to).toBeNull();
    expect(page.html).toContain("Acme &lt;AI&gt;");
    expect(page.html).not.toContain("Wattle");
    const r = await call(id, "estimate_bas", { transactions: [{ kind: "sale", amount: 110 }] });
    expect(r.text).toContain(`Ask ${partner.name}`);
    expect(r.text).not.toContain("A$29");
  });
});

describe("reseller's clients", () => {
  it("renew, are invoiced at wholesale, and can be cancelled", async () => {
    const { apiKey } = createPartner(s.db, { name: "Beta", model: "reseller" });
    await fetch(`${s.url}/partner/v1/clients`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ email: "c2@edge.example", businessName: "C2", plan: "pro" }) });
    const id = accountIdFor(s.db, "c2@edge.example");
    expect(row(id).period_end).toBeTruthy();
    expect(invoices(id)).toEqual([{ kind: "start", status: "paid", total_cents: 2030 }]);
    expect(advanceClock(s.db, id, undefined, new Date(Date.now() + 32 * DAY)).map((x) => x.type)).toEqual(["renewed"]);
    setCancel(s.db, id, undefined, true);
    expect(advanceClock(s.db, id, undefined, new Date(Date.now() + 64 * DAY)).map((x) => x.type)).toEqual(["canceled"]);
  });
});

describe("Stripe events", () => {
  it("an abandoned second checkout doesn't end the plan already paid for", async () => {
    const { id } = await account("second@edge.example");
    await hook("customer.subscription.created", sub("sub_main", id, "active"));
    for (const status of ["incomplete_expired", "past_due", "unpaid", "canceled"]) expect((await hook("customer.subscription.updated", sub("sub_try", id, status, "business"))).result).toBe("ignored");
    expect(row(id)).toMatchObject({ plan: "pro", status: "active", stripe_subscription_id: "sub_main" });
  });
  it("a first payment that never went through leaves a free account free", async () => {
    const { id } = await account("expired@edge.example");
    await hook("customer.subscription.updated", sub("sub_x", id, "incomplete_expired"));
    expect(row(id)).toMatchObject({ plan: "free", status: "free" });
  });
  it("a cancellation made in Stripe's portal shows on the account", async () => {
    const { id } = await account("portal@edge.example");
    await hook("customer.subscription.updated", sub("sub_c", id, "active", "pro", { cancel_at_period_end: true }));
    expect(row(id).cancel_at_period_end).toBe(1);
    await hook("customer.subscription.updated", sub("sub_c", id, "active", "pro", { cancel_at_period_end: false }));
    expect(row(id).cancel_at_period_end).toBe(0);
  });
  const paid = (id: string, plan: string, extra: object) => ({ customer: `cus_${id}`, parent: { subscription_details: { subscription: `sub_${id}`, metadata: { account_id: id, plan } } }, ...extra });
  const months = (id: string) => s.db.prepare("SELECT month, plan, mrr_cents FROM revenue_months WHERE account_id = ? ORDER BY month").all(id);
  it("books an invoice under its own plan and month, even when it arrives first or late", async () => {
    const { id } = await account("early@edge.example");
    await hook("invoice.paid", paid(id, "business", { amount_paid: 7900, total_excluding_tax: 7182, billing_reason: "subscription_create" }), Date.parse("2026-10-31T23:59:00Z") / 1000);
    expect(months(id)).toEqual([{ month: "2026-10", plan: "business", mrr_cents: 7182 }]);
  });
  it("doesn't take a proration or extra calls for the monthly price", async () => {
    const { id } = await account("prorata@edge.example");
    const at = Date.parse("2026-10-10T00:00:00Z") / 1000;
    await hook("invoice.paid", paid(id, "business", { amount_paid: 1210, total_excluding_tax: 1100, billing_reason: "subscription_update" }), at);
    expect(months(id)).toMatchObject([{ mrr_cents: 7182 }]);
    await hook("invoice.paid", paid(id, "business", { amount_paid: 17_900, total_excluding_tax: 16_273, billing_reason: "subscription_cycle" }), at + 5);
    expect(months(id)).toMatchObject([{ mrr_cents: 7182 }]);
  });
});

describe("usage and revenue", () => {
  it("doesn't bill calls that a plan at no charge paid for", async () => {
    const { id } = await paying("comp@edge.example");
    const start = new Date(Date.now() - 20 * DAY);
    s.db.prepare("UPDATE accounts SET period_start = ?, period_end = ?, anchor_day = ? WHERE id = ?").run(start.toISOString(), addMonths(start, 1).toISOString(), start.getUTCDate(), id);
    use(id, 1000);
    addRule(s.db, id, undefined, { kind: "plan", plan: "business", reason: "Case study" });
    for (let i = 0; i < 3; i++) expect((await call(id, "calculate_gst", { amount: 10, mode: "add" })).isError).toBe(false);
    s.db.prepare("UPDATE usage_events SET outcome = 'ok' WHERE account_id = ?").run(id);
    // 500 more, copied from a real comped call so they carry whatever it carries.
    const cols = (s.db.prepare("PRAGMA table_info(usage_events)").all() as { name: string }[]).map((c) => c.name).filter((c) => c !== "id").join(", ");
    for (let i = 0; i < 500; i++) s.db.prepare(`INSERT INTO usage_events (${cols}) SELECT ${cols} FROM usage_events WHERE id = (SELECT MAX(id) FROM usage_events WHERE account_id = ?)`).run(id);
    const next = (await detail(id)).steps[0];
    expect(next.invoice.totalCents).toBe(2900);
    advanceClock(s.db, id, undefined, new Date(Date.now() + 13 * DAY));
    expect(invoices(id).at(-1)).toMatchObject({ kind: "renewal", total_cents: 2900 });
    resetClock(s.db, id, undefined);
    rollUpMonth(s.db, id);
    expect(s.db.prepare("SELECT usage_cents, calls FROM revenue_months WHERE account_id = ?").get(id)).toEqual({ usage_cents: 0, calls: 1503 });
  });
  it("keeps a month's extra-call revenue after the customer leaves", async () => {
    const { id } = await paying("gone@edge.example");
    use(id, 1100);
    await flushUsage(s.db, s.billing);
    const cents = () => (s.db.prepare("SELECT usage_cents FROM revenue_months WHERE account_id = ? AND month = ?").get(id, monthKey()) as { usage_cents: number }).usage_cents;
    expect(cents()).toBe(182);
    s.db.prepare("UPDATE accounts SET plan = 'free', status = 'canceled' WHERE id = ?").run(id);
    use(id, 1);
    await flushUsage(s.db, s.billing);
    expect(cents()).toBeGreaterThanOrEqual(182);
  });
  it("shows the full monthly revenue on the first of the month, before anyone has renewed", async () => {
    await paying("first-of-month@edge.example");
    const now = overview(s.db).mrrCents;
    vi.useFakeTimers({ now: addMonths(new Date(`${monthKey()}-01T00:05:00Z`), 1), toFake: ["Date"] });
    try { expect(overview(s.db).mrrCents).toBe(now); } finally { vi.useRealTimers(); }
    expect(now).toBeGreaterThan(0);
  });
  it("offers no undo for a credit the meter ledger already counts as given", async () => {
    const { id } = await paying("credit@edge.example");
    const { auditId } = addBalance(s.db, id, 500, "Counted twice");
    const r = await fetch(`${s.url}/api/console/accounts/${id}/undo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ auditId }) });
    expect(r.status).toBe(409);
    expect(row(id).balance_cents).toBe(500);
  });
});

describe("the live list of requests", () => {
  it("catches up after a burst without leaving a gap", async () => {
    const top = (s.db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM request_log").get() as { n: number }).n;
    const ins = s.db.prepare("INSERT INTO request_log (at, method, outcome, status, duration_ms) VALUES (?, 'tools/list', 'ok', 200, 1)");
    for (let i = 0; i < 150; i++) ins.run(new Date().toISOString());
    const seen: number[] = [];
    for (let after = top; ; after = seen.at(-1)!) {
      const { rows } = await fetch(`${s.url}/api/console/requests?after=${after}`).then((r) => r.json()) as { rows: { id: number }[] };
      if (!rows.length) break;
      seen.push(...rows.map((r) => r.id).reverse());
    }
    expect(seen).toEqual(Array.from({ length: 150 }, (_, i) => top + 1 + i));
  });
});

describe("the invoice view", () => {
  it("reads amounts the way people type them, and never turns a typo into zero", () => {
    expect(["1,200", "1 200.50", "A$42", "3,2", ".5", "1,234,567.89"].map(parseAmount)).toEqual([1200, 1200.5, 42, 3.2, 0.5, 1234567.89]);
    expect(["", "abc", "-5", "1.2.3", "1,2,3"].map(parseAmount)).toEqual([null, null, null, null, null]);
  });
  it("keeps a unit price of a fraction of a cent through an edit", () => {
    const l = priceLine({ description: "Label", quantity: 100, unitPrice: 0.125 });
    expect(unitText(l.unitPrice)).toBe("0.125");
    expect(unitText(42)).toBe("42.00");
    expect(reprice(l, { quantity: 1000 }, false)).toEqual(priceLine({ description: "Label", quantity: 1000, unitPrice: 0.125 }));
  });
});

describe("tools", () => {
  it("doesn't use up the free trial of someone who already has the plan at no charge, or whose payment is overdue", async () => {
    const a = await account("trial@edge.example");
    const mcp = async (token: string, name: string) => {
      const r = await fetch(`${s.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) });
      const t = await r.text();
      return JSON.parse(t.startsWith("{") ? t : /^data: (.*)$/m.exec(t)![1]).result;
    };
    addRule(s.db, a.id, undefined, { kind: "plan", plan: "business", reason: "Press account" });
    expect((await mcp(a.token, "start_trial")).structuredContent.started).toBe(false);
    expect(hasFunnelEvent(s.db, a.id, "trial_started")).toBe(false);
    const b = await paying("trial2@edge.example");
    s.db.prepare("UPDATE accounts SET status = 'past_due', grace_ends_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), b.id);
    expect((await mcp(b.token, "start_trial")).structuredContent.started).toBe(false);
    expect(row(b.id).status).toBe("past_due");
    expect((await mcp(b.token, "account_status")).structuredContent.trialAvailable).toBe(false);
  });
  it("prices a fraction of a cent per unit without rounding it up first", () => {
    expect(priceLine({ description: "Label", quantity: 1000, unitPrice: 0.125 }).exclusiveCents).toBe(12_500);
    expect(dollarsToCents(1.005)).toBe(101);
    expect(priceLine({ description: "Bolt", quantity: 3, unitPrice: 1.005 }).exclusiveCents).toBe(302);
  });
  it("dates an invoice by the seller's own calendar", () => {
    const at = new Date("2026-12-24T21:30:00Z"); // 8.30 am on the 25th in Sydney
    expect(localDate("AU", at)).toBe("2026-12-25");
    expect(localDate("NZ", new Date("2026-12-24T11:30:00Z"))).toBe("2026-12-25");
    expect(localDate("GB", at)).toBe("2026-12-24");
  });
  it("doesn't pass an invoice without the seller's or a big buyer's name", () => {
    const inv = (seller: string) => buildInvoice({ seller: { name: seller, abn: "53 004 085 616" }, buyer: { name: "B" }, lines: [{ description: "x", quantity: 1, unitPrice: 1 }] }, "D");
    expect(inv("  ").compliance.ok).toBe(false);
    expect(inv("Saltbush").compliance.ok).toBe(true);
  });
});
