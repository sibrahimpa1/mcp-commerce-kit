import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountIdFor, getTokens, startTestServer, type TestServer } from "./helpers.js";
import { StripeBilling, flushUsage, signPayload, type BillingProvider } from "../src/billing/stripe.js";
import { recoverUsage } from "../src/billing/metering.js";
import { effectivePlan, getAccount } from "../src/accounts.js";

let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s.close(); });

let n = 0;
const send = async (type: string, created: number, object: Record<string, unknown>, over: Record<string, unknown> = {}) => {
  const payload = JSON.stringify({ id: `evt_r${++n}`, object: "event", type, created, livemode: false, data: { object }, ...over });
  const res = await fetch(`${s.url}/billing/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": signPayload(payload, s.cfg.stripeWebhookSecret) }, body: payload });
  return { status: res.status, ...(await res.json()) };
};
const sub = (id: string, account: string, status: string, plan = "pro", extra = {}) => ({ id, customer: `cus_${account}`, status, metadata: { account_id: account, plan }, ...extra });
async function account(email: string) { await getTokens(s, email); return accountIdFor(s.db, email); }

describe("webhook ordering", () => {
  it("drops a state change older than the newest one applied", async () => {
    const id = await account("order@x.example");
    await send("customer.subscription.updated", 200, sub("sub_o", id, "past_due"));
    expect((await send("customer.subscription.updated", 100, sub("sub_o", id, "active"))).result).toBe("stale");
    expect(getAccount(s.db, id)!.status).toBe("past_due");
  });
  it("doesn't revive an ended subscription, and lets a new one start", async () => {
    const id = await account("ended@x.example");
    await send("customer.subscription.created", 100, sub("sub_1", id, "active"));
    await send("customer.subscription.deleted", 200, sub("sub_1", id, "canceled"));
    expect((await send("customer.subscription.updated", 200, sub("sub_1", id, "active"))).result).toBe("stale");
    expect(getAccount(s.db, id)!.status).toBe("canceled");
    await send("customer.subscription.created", 300, sub("sub_2", id, "active"));
    expect((await send("customer.subscription.deleted", 400, sub("sub_other", id, "canceled"))).result).toBe("ignored");
    expect(getAccount(s.db, id)).toMatchObject({ status: "active", stripe_subscription_id: "sub_2" });
  });
  it("applies an event that arrived before its account did", async () => {
    const o = sub("sub_late", "acct_late", "active");
    const payload = { id: "evt_early" };
    expect((await send("customer.subscription.created", 100, o, payload)).result).toBe("unmatched");
    s.db.prepare("INSERT INTO accounts (id, email, period_start, created_at) VALUES ('acct_late', 'late@x.example', '2026-01-01', '2026-01-01')").run();
    expect((await send("customer.subscription.created", 100, o, payload)).result).toBe("applied");
  });
  it("takes the plan from the price when the metadata is out of date", async () => {
    const id = await account("portal@x.example");
    const items = { data: [{ price: { metadata: { plan: "business" } }, current_period_start: 1_790_000_000, current_period_end: 1_792_592_000 }] };
    await send("customer.subscription.updated", 100, sub("sub_p", id, "active", "pro", { items }));
    expect(getAccount(s.db, id)).toMatchObject({ plan: "business", period_end: new Date(1_792_592_000_000).toISOString() });
  });
  it("refuses live-mode events and unpaid checkouts", async () => {
    const id = await account("unpaid@x.example");
    expect((await send("checkout.session.completed", 1, { client_reference_id: id, metadata: { plan: "pro" }, payment_status: "unpaid" })).result).toBe("ignored");
    expect((await send("customer.subscription.created", 1, sub("sub_l", id, "active"), { livemode: true })).status).toBe(400);
    expect(getAccount(s.db, id)!.status).toBe("free");
  });
  it("answers 500 when applying fails, changes nothing, and applies on the retry", async () => {
    const id = await account("fail@x.example");
    s.db.exec("CREATE TRIGGER boom BEFORE UPDATE OF stripe_event_at ON accounts BEGIN SELECT RAISE(ABORT, 'secret detail'); END");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await send("customer.subscription.created", 1, sub("sub_f", id, "active"), { id: "evt_retry" });
    quiet.mockRestore();
    s.db.exec("DROP TRIGGER boom");
    expect(first).toMatchObject({ status: 500, error: "not applied, send it again" });
    expect(getAccount(s.db, id)!.status).toBe("free");
    expect((await send("customer.subscription.created", 1, sub("sub_f", id, "active"), { id: "evt_retry" })).result).toBe("applied");
  });
  it("keeps one grace period across repeated failures", async () => {
    const id = await account("grace@x.example");
    await send("customer.subscription.created", 1, sub("sub_g", id, "active"));
    const fail = (t: number) => send("invoice.payment_failed", t, { customer: `cus_${id}`, parent: { subscription_details: { subscription: "sub_g" } } });
    await fail(2);
    s.db.prepare("UPDATE accounts SET grace_ends_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), id);
    await fail(3);
    expect(effectivePlan(getAccount(s.db, id)!)).toBe("free");
  });
});

describe("checkout", () => {
  it("charges once for a double submit", async () => {
    const id = await account("double@x.example");
    const { url } = await s.billing.createCheckout(getAccount(s.db, id)!, "pro");
    await Promise.all([1, 2, 3].map(() => fetch(`${s.url}/billing/demo-checkout/${url.split("/").pop()}/pay`, { method: "POST", redirect: "manual" })));
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM webhook_events WHERE id IN (SELECT event_id FROM webhook_deliveries WHERE account_id = ? AND type = 'invoice.paid')").get(id)).toEqual({ n: 1 });
  });
  it("sends an existing subscriber to the portal instead of a second subscription", async () => {
    const create = vi.fn(async () => ({ url: "https://billing.stripe.example/p" }));
    const stripe = { billingPortal: { sessions: { create } }, checkout: { sessions: { create: () => { throw new Error("second subscription"); } } } };
    const b = new StripeBilling(s.cfg, s.db, {}, stripe as never);
    const id = await account("sub@x.example");
    await send("customer.subscription.created", 1, sub("sub_live", id, "active"));
    expect((await b.createCheckout(getAccount(s.db, id)!, "business")).url).toMatch(/billing\.stripe/);
    expect(create).toHaveBeenCalledOnce();
  });
});

describe("metering outbox", () => {
  const sent: { id: string; calls: number }[] = [];
  let mode: "ok" | "timeout" | "down" = "ok";
  const billing: BillingProvider = {
    mode: "stripe-test",
    createCheckout: async () => ({ url: "" }),
    meterTotal: async () => 0,
    reportUsage: async (_a, calls, id) => {
      if (mode === "down") throw new Error("503");
      if (!sent.some((x) => x.id === id)) sent.push({ id, calls }); // Stripe de-duplicates by identifier
      if (mode === "timeout") throw new Error("timed out after Stripe accepted it");
    },
  };
  const at = (min: number) => () => new Date(Date.now() + min * 60_000);
  const use = (id: string, k: number, when = new Date()) => { for (let i = 0; i < k; i++) s.db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, created_at) VALUES (?, 't', 'ok', 1, ?)").run(id, when.toISOString()); };
  const customer = async (email: string) => { const id = await account(email); s.db.prepare("UPDATE accounts SET plan='pro', status='active', stripe_customer_id = ? WHERE id = ?").run(`cus_${id}`, id); return id; };

  it("bills each call once when Stripe times out after accepting and more calls follow", async () => {
    const id = await customer("m1@x.example");
    use(id, 3);
    mode = "timeout";
    expect(await flushUsage(s.db, billing)).toBe(0);
    use(id, 2);
    mode = "ok";
    await flushUsage(s.db, billing, at(5));
    expect(sent.reduce((t, x) => t + x.calls, 0)).toBe(5);
    expect(await flushUsage(s.db, billing, at(10))).toBe(0);
  });
  it("holds a batch that has been uncertain for longer than Stripe de-duplicates", async () => {
    const id = await customer("m2@x.example");
    use(id, 1);
    mode = "timeout";
    await flushUsage(s.db, billing);
    mode = "ok";
    await flushUsage(s.db, billing, at(25 * 60));
    expect(s.db.prepare("SELECT state FROM meter_batches WHERE account_id = ?").get(id)).toEqual({ state: "held" });
  });
  it("keeps usage of an account that has no Stripe customer yet, without blocking others", async () => {
    const a = await account("m3@x.example"), b = await customer("m4@x.example");
    use(a, 4); use(b, 6);
    expect(await flushUsage(s.db, billing)).toBe(6);
    s.db.prepare("UPDATE accounts SET stripe_customer_id = 'cus_m3' WHERE id = ?").run(a);
    expect(await flushUsage(s.db, billing, at(61))).toBe(4);
  });
  it("books late usage in the month it happened", async () => {
    const id = await customer("m5@x.example");
    use(id, 2, new Date("2026-09-30T23:59:00Z")); use(id, 1, new Date("2026-10-01T00:01:00Z"));
    expect(await flushUsage(s.db, billing)).toBe(3);
    expect(s.db.prepare("SELECT month, calls FROM revenue_months WHERE account_id = ? ORDER BY month").all(id)).toEqual([{ month: "2026-09", calls: 2 }, { month: "2026-10", calls: 1 }]);
  });
  it("doesn't bill a call that was running when the process died", async () => {
    const id = await customer("m6@x.example");
    s.db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, reported, created_at) VALUES (?, 't', 'ok', 1, 2, ?)").run(id, new Date().toISOString());
    expect(await flushUsage(s.db, billing)).toBe(0);
    expect(recoverUsage(s.db)).toBe(1);
    expect(await flushUsage(s.db, billing)).toBe(0);
  });
});

it("reports not ready while it drains", async () => {
  expect((await fetch(`${s.url}/readyz`)).status).toBe(200);
  s.state.stopping = true;
  expect((await fetch(`${s.url}/readyz`)).status).toBe(503);
  expect((await fetch(`${s.url}/healthz`)).status).toBe(200);
});
