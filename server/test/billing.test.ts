import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountIdFor, getTokens, startTestServer, type TestServer } from "./helpers.js";
import { signPayload, flushUsage, recordRevenue } from "../src/billing/stripe.js";
import { getAccount, hasFunnelEvent } from "../src/accounts.js";
import { createPartner, partnerStatement } from "../src/partners/partners.js";
import { seed } from "../src/gtm/seed.js";

let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s.close(); });

const post = (event: object, sig?: string) => {
  const payload = JSON.stringify(event);
  return fetch(`${s.url}/billing/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": sig ?? signPayload(payload, s.cfg.stripeWebhookSecret) },
    body: payload,
  });
};
const evt = (id: string, type: string, object: object) => ({ id, object: "event", type, created: 1, livemode: false, data: { object } });

describe("Stripe webhooks", () => {
  it("rejects an unsigned or tampered event", async () => {
    const res = await post(evt("evt_x", "checkout.session.completed", {}), "t=1,v1=deadbeef");
    expect(res.status).toBe(400);
  });

  it("activates the plan on checkout, is idempotent, and downgrades on cancel", async () => {
    await getTokens(s, "buyer@x.example");
    const id = accountIdFor(s.db, "buyer@x.example");
    const done = evt("evt_1", "checkout.session.completed", { client_reference_id: id, customer: "cus_1", subscription: "sub_1", metadata: { plan: "pro", account_id: id } });
    expect((await (await post(done)).json()).result).toBe("applied");
    expect((await (await post(done)).json()).result).toBe("duplicate");
    expect(getAccount(s.db, id)).toMatchObject({ plan: "pro", status: "active", stripe_customer_id: "cus_1" });
    expect(hasFunnelEvent(s.db, id, "converted")).toBe(true);

    await post(evt("evt_2", "invoice.payment_failed", { customer: "cus_1" }));
    expect(getAccount(s.db, id)!.status).toBe("past_due");

    await post(evt("evt_3", "customer.subscription.deleted", { id: "sub_1", customer: "cus_1", status: "canceled", metadata: { account_id: id } }));
    expect(getAccount(s.db, id)).toMatchObject({ plan: "free", status: "canceled" });
    expect(hasFunnelEvent(s.db, id, "churned")).toBe(true);
  });

  it("demo checkout goes through the same signed webhook path", async () => {
    const { tokens } = await getTokens(s, "demo@x.example");
    expect(tokens.access_token).toBeTruthy();
    const id = accountIdFor(s.db, "demo@x.example");
    const { url } = await s.billing.createCheckout(getAccount(s.db, id)!, "business");
    const sessionId = url.split("/").pop()!;
    const page = await fetch(url).then((r) => r.text());
    expect(page).toContain("A$79.00");
    expect(page).toContain("GST (10%)");
    const pay = await fetch(`${s.url}/billing/demo-checkout/${sessionId}/pay`, { method: "POST", redirect: "manual" });
    expect(pay.status).toBe(303);
    expect(getAccount(s.db, id)).toMatchObject({ plan: "business", status: "active" });
    const rev = s.db.prepare("SELECT mrr_cents FROM revenue_months WHERE account_id = ?").get(id) as { mrr_cents: number };
    expect(rev.mrr_cents).toBe(7182); // A$79 incl. GST → A$71.82 net
  });
});

describe("partner channel", () => {
  it("reseller provisions a paid client: wholesale margin booked, white-label brand applied", async () => {
    const res = await fetch(`${s.url}/api/gtm/demo-partner`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Acme AI", model: "reseller", whiteLabelName: "Acme Books Copilot" }) });
    const { apiKey } = await res.json();
    const prov = await fetch(`${s.url}/partner/v1/clients`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ email: "client@acme-client.example", businessName: "Acme Client Pty Ltd", plan: "pro" }),
    });
    expect(prov.status).toBe(201);
    const body = await prov.json();
    expect(body.connect.connectorName).toBe("Acme Books Copilot");
    expect(body.account).toMatchObject({ plan: "pro", status: "active", channel: "partner" });

    const stmt = await fetch(`${s.url}/partner/v1/statement`, { headers: { authorization: `Bearer ${apiKey}` } }).then((r) => r.json());
    expect(stmt.totals.clientRetailCents).toBe(2900);
    expect(stmt.totals.partnerEarningsCents).toBe(Math.round(2636 * 0.3)); // 30% of A$26.36 net
    expect(stmt.totals.ourNetRevenueCents + stmt.totals.partnerEarningsCents).toBe(2636);

    // The consent screen shows the partner's brand for its clients.
    const html = await fetch(`${s.url}/oauth/authorize?${new URLSearchParams({ client_id: "nope", redirect_uri: "x" })}`).then((r) => r.text());
    expect(html).toContain("Wattle"); // unknown client → default brand on the error page
  });

  it("rejects bad partner keys", async () => {
    const res = await fetch(`${s.url}/partner/v1/clients`, { headers: { authorization: "Bearer wpk_test_wrong" } });
    expect(res.status).toBe(401);
  });

  it("referral partners earn a revenue share only in the first 12 months", () => {
    const { partner } = createPartner(s.db, { name: "Ref Co", model: "referral" });
    s.db.prepare("INSERT INTO accounts (id, email, plan, status, channel, partner_id, period_start, created_at) VALUES ('acct_ref', 'r@x.example', 'pro', 'active', 'partner', ?, ?, ?)")
      .run(partner.id, "2025-01-01T00:00:00Z", "2025-01-01T00:00:00Z");
    const acct = getAccount(s.db, "acct_ref")!;
    recordRevenue(s.db, acct, 2900, 2636, "2025-03"); // month 3: inside the window
    recordRevenue(s.db, acct, 2900, 2636, "2026-02"); // month 14: outside
    expect(partnerStatement(s.db, partner, "2025-03").totals).toMatchObject({ partnerEarningsCents: 527, ourNetRevenueCents: 2109 });
    expect(partnerStatement(s.db, partner, "2026-02").totals).toMatchObject({ partnerEarningsCents: 0, ourNetRevenueCents: 2636 });
  });
});

describe("usage metering", () => {
  it("flushes billable calls once and rolls them into the month", async () => {
    const id = accountIdFor(s.db, "demo@x.example");
    const ins = s.db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, created_at) VALUES (?, 'calculate_gst', 'ok', 1, ?)");
    for (let i = 0; i < 5; i++) ins.run(id, new Date().toISOString());
    expect(await flushUsage(s.db, s.billing)).toBe(5);
    expect(await flushUsage(s.db, s.billing)).toBe(0);
    const m = s.db.prepare("SELECT calls FROM revenue_months WHERE account_id = ?").get(id) as { calls: number };
    expect(m.calls).toBe(5);
  });
});

describe("synthetic seed", () => {
  it("is deterministic and produces a sane funnel", async () => {
    const t = await startTestServer();
    const a = seed(t.db, new Date("2026-11-05T00:00:00Z"));
    const t2 = await startTestServer();
    const b = seed(t2.db, new Date("2026-11-05T00:00:00Z"));
    expect(a).toEqual(b);
    const n = (type: string) => (t.db.prepare("SELECT COUNT(*) AS n FROM funnel_events WHERE type = ?").get(type) as { n: number }).n;
    expect(n("installed")).toBeGreaterThan(1500);
    expect(n("activated") / n("installed")).toBeGreaterThan(0.3);
    expect(n("converted")).toBeLessThan(n("activated"));
    await t.close(); await t2.close();
  });
});
