import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import type { Config } from "../config.js";
import { nowIso, type DB } from "../db.js";
import { addMonths, trackFunnel, type Account } from "../accounts.js";
import { PLANS, exGst, type PlanId } from "./plans.js";

export { applyStripeEvent, receiveWebhook, signPayload, verifyWebhook } from "./webhooks.js";
export { recordRevenue } from "./revenue.js";
export { flushUsage } from "./metering.js";

/**
 * Billing has two interchangeable back ends:
 *  - StripeBilling: real Stripe API in TEST MODE (checkout, subscriptions, Billing Meters).
 *  - DemoBilling:   no network. Simulated checkout page; on "pay" it builds a
 *                   Stripe-shaped event, signs it with the webhook secret and
 *                   feeds it through the SAME verify-and-apply path as Stripe.
 */
export interface BillingProvider {
  mode: "stripe-test" | "demo";
  createCheckout(acct: Account, plan: PlanId): Promise<{ url: string }>;
  /** `identifier` stays the same across retries of one batch, so Stripe counts it once. */
  reportUsage(acct: Account, calls: number, identifier: string, usedAt: Date): Promise<void>;
  /** Calls the processor has on its meter for one account and period. */
  meterTotal(acct: Account, start: Date, end: Date): Promise<number>;
}

/** Stripe subscriptions that are still running: a second checkout would bill the customer twice. */
export const hasLiveSubscription = (acct: Account) => !!acct.stripe_subscription_id && ["active", "past_due"].includes(acct.status);

export class StripeBilling implements BillingProvider {
  mode = "stripe-test" as const;
  private stripe: Stripe;
  constructor(private cfg: Config, private db: DB, private env = process.env, stripe?: Stripe) {
    this.stripe = stripe ?? new Stripe(cfg.stripeSecretKey!, { timeout: 10_000, maxNetworkRetries: 2 });
  }
  private price(plan: PlanId, kind: "base" | "usage") {
    const key = `STRIPE_PRICE_${plan.toUpperCase()}${kind === "usage" ? "_USAGE" : ""}`;
    const id = this.env[key];
    if (!id) throw new Error(`${key} is not set. Run \`npm run stripe:setup\` and copy the printed price IDs into .env`);
    return id;
  }
  async createCheckout(acct: Account, plan: PlanId) {
    if (hasLiveSubscription(acct) && acct.stripe_customer_id) {
      // Changing plan happens on the existing subscription, with Stripe's own proration.
      const portal = await this.stripe.billingPortal.sessions.create({
        customer: acct.stripe_customer_id,
        return_url: `${this.cfg.publicUrl}/billing/success`,
        flow_data: { type: "subscription_update", subscription_update: { subscription: acct.stripe_subscription_id! } },
      });
      return { url: portal.url };
    }
    const taxRate = this.env.STRIPE_TAX_RATE_GST;
    const session = await this.stripe.checkout.sessions.create({
      mode: "subscription",
      client_reference_id: acct.id,
      ...(acct.stripe_customer_id ? { customer: acct.stripe_customer_id } : { customer_email: acct.email }),
      line_items: [
        { price: this.price(plan, "base"), quantity: 1, ...(taxRate ? { tax_rates: [taxRate] } : {}) },
        { price: this.price(plan, "usage") },
      ],
      subscription_data: { metadata: { account_id: acct.id, plan } },
      metadata: { account_id: acct.id, plan },
      // ABN collection for B2B tax invoices.
      tax_id_collection: { enabled: true },
      success_url: `${this.cfg.publicUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${this.cfg.publicUrl}/billing/cancelled`,
    });
    trackFunnel(this.db, acct.id, "checkout_started", { plan });
    return { url: session.url! };
  }
  async reportUsage(acct: Account, calls: number, identifier: string, usedAt: Date) {
    await this.stripe.billing.meterEvents.create({
      event_name: this.env.STRIPE_METER_EVENT_NAME ?? "wattle_tool_calls",
      identifier,
      timestamp: Math.floor(usedAt.getTime() / 1000),
      payload: { stripe_customer_id: acct.stripe_customer_id!, value: String(calls) },
    });
  }
  async meterTotal(acct: Account, start: Date, end: Date) {
    const meter = this.env.STRIPE_METER_ID;
    if (!meter) throw new Error("STRIPE_METER_ID is not set. Run `npm run stripe:setup`.");
    if (!acct.stripe_customer_id) return 0;
    let total = 0;
    // Stripe wants whole minutes, and an end that isn't in the future.
    const minute = (d: Date) => Math.floor(Math.min(d.getTime(), Date.now()) / 60_000) * 60;
    for await (const s of this.stripe.billing.meters.listEventSummaries(meter, { customer: acct.stripe_customer_id, start_time: minute(start), end_time: minute(end), limit: 100 })) total += s.aggregated_value;
    return total;
  }
}

/** down: refused | timeout: accepted, but the answer never arrived | lost: acknowledged, never recorded */
export type MeterFault = "down" | "timeout" | "lost";

export class DemoBilling implements BillingProvider {
  mode = "demo" as const;
  constructor(private cfg: Config, private db: DB) {}
  async createCheckout(acct: Account, plan: PlanId) {
    const id = `cs_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    this.db.prepare("INSERT INTO checkout_sessions (id, account_id, plan, created_at) VALUES (?, ?, ?, ?)").run(id, acct.id, plan, nowIso());
    trackFunnel(this.db, acct.id, "checkout_started", { plan });
    return { url: `${this.cfg.publicUrl}/billing/demo-checkout/${id}` };
  }
  /** Makes the next delivery misbehave the way a network does. Used by tests and the console. */
  fault: MeterFault | null = null;
  async reportUsage(acct: Account, calls: number, identifier: string, usedAt: Date) {
    const fault = this.fault;
    this.fault = null;
    if (fault === "down") throw new Error("503 from the meter");
    const put = (id: string) =>
      this.db.prepare("INSERT OR IGNORE INTO demo_meter_events (identifier, account_id, calls, used_at, received_at) VALUES (?, ?, ?, ?, ?)").run(id, acct.id, calls, usedAt.toISOString(), nowIso());
    if (fault !== "lost") put(identifier);
    if (fault === "timeout") throw new Error("timed out waiting for the meter");
  }
  async meterTotal(acct: Account, start: Date, end: Date) {
    return (this.db.prepare("SELECT COALESCE(SUM(calls), 0) AS n FROM demo_meter_events WHERE account_id = ? AND cancelled_at IS NULL AND used_at >= ? AND used_at < ?").get(acct.id, start.toISOString(), end.toISOString()) as { n: number }).n;
  }

  /** Build the events Stripe would send for a completed subscription checkout. */
  completedCheckoutEvents(sessionId: string): Stripe.Event[] {
    const s = this.db.prepare("SELECT * FROM checkout_sessions WHERE id = ?").get(sessionId) as
      | { id: string; account_id: string; plan: PlanId }
      | undefined;
    if (!s) throw new Error("unknown checkout session");
    const customer = `cus_demo_${s.account_id.slice(5)}`;
    const subscription = `sub_demo_${s.id.slice(8)}`;
    const amount = PLANS[s.plan].monthlyCents;
    const created = Math.floor(Date.now() / 1000);
    const meta = { account_id: s.account_id, plan: s.plan };
    const ev = (type: string, object: Record<string, unknown>) =>
      ({ id: `evt_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`, object: "event", type, created, livemode: false, data: { object } }) as unknown as Stripe.Event;
    const end = Math.floor(addMonths(new Date(created * 1000), 1).getTime() / 1000);
    return [
      ev("customer.subscription.created", {
        object: "subscription", id: subscription, customer, status: "active", metadata: meta,
        items: { data: [{ price: { metadata: { plan: s.plan } }, current_period_start: created, current_period_end: end }] },
      }),
      ev("checkout.session.completed", {
        object: "checkout.session", id: s.id, mode: "subscription", client_reference_id: s.account_id,
        customer, subscription, currency: "aud", amount_total: amount, metadata: meta, payment_status: "paid",
      }),
      ev("invoice.paid", {
        object: "invoice", id: `in_demo_${s.id.slice(8)}`, customer, currency: "aud",
        amount_paid: amount, total_excluding_tax: exGst(amount), period_start: created,
        parent: { type: "subscription_details", subscription_details: { subscription, metadata: meta } },
      }),
    ];
  }
}

export function createBilling(cfg: Config, db: DB): BillingProvider {
  return cfg.demoBilling ? new DemoBilling(cfg, db) : new StripeBilling(cfg, db);
}
