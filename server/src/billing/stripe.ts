import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import type { Config } from "../config.js";
import { nowIso, type DB } from "../db.js";
import { getAccount, monthKey, setPlan, trackFunnel, type Account } from "../accounts.js";
import { PLANS, PARTNER_DEFAULTS, exGst, type PlanId } from "./plans.js";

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
  reportUsage(acct: Account, calls: number, idempotencyKey: string): Promise<void>;
}

// A Stripe client is needed even in demo mode for webhook signature helpers;
// these helpers are pure crypto and never call the network.
const offlineStripe = new Stripe("sk_test_offline_signature_helpers_only");

export class StripeBilling implements BillingProvider {
  mode = "stripe-test" as const;
  private stripe: Stripe;
  constructor(private cfg: Config, private db: DB, private env = process.env) {
    this.stripe = new Stripe(cfg.stripeSecretKey!);
  }
  private price(plan: PlanId, kind: "base" | "usage") {
    const key = `STRIPE_PRICE_${plan.toUpperCase()}${kind === "usage" ? "_USAGE" : ""}`;
    const id = this.env[key];
    if (!id) throw new Error(`${key} is not set. Run \`npm run stripe:setup\` and copy the printed price IDs into .env`);
    return id;
  }
  async createCheckout(acct: Account, plan: PlanId) {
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
  async reportUsage(acct: Account, calls: number, idempotencyKey: string) {
    if (!acct.stripe_customer_id || calls <= 0) return;
    await this.stripe.billing.meterEvents.create({
      event_name: this.env.STRIPE_METER_EVENT_NAME ?? "wattle_tool_calls",
      identifier: idempotencyKey,
      payload: { stripe_customer_id: acct.stripe_customer_id, value: String(calls) },
    });
  }
}

export class DemoBilling implements BillingProvider {
  mode = "demo" as const;
  constructor(private cfg: Config, private db: DB) {}
  async createCheckout(acct: Account, plan: PlanId) {
    const id = `cs_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    this.db.prepare("INSERT INTO checkout_sessions (id, account_id, plan, created_at) VALUES (?, ?, ?, ?)").run(id, acct.id, plan, nowIso());
    trackFunnel(this.db, acct.id, "checkout_started", { plan });
    return { url: `${this.cfg.publicUrl}/billing/demo-checkout/${id}` };
  }
  async reportUsage() {
    /* usage is aggregated locally into revenue_months by flushUsage */
  }

  /** Build the events Stripe would send for a completed subscription checkout. */
  completedCheckoutEvents(sessionId: string): Stripe.Event[] {
    const s = this.db.prepare("SELECT * FROM checkout_sessions WHERE id = ?").get(sessionId) as
      | { id: string; account_id: string; plan: PlanId }
      | undefined;
    if (!s) throw new Error("unknown checkout session");
    const customer = `cus_demo_${s.account_id.slice(5)}`;
    const subscription = `sub_demo_${s.account_id.slice(5)}`;
    const amount = PLANS[s.plan].monthlyCents;
    const created = Math.floor(Date.now() / 1000);
    const meta = { account_id: s.account_id, plan: s.plan };
    const ev = (type: string, object: Record<string, unknown>) =>
      ({ id: `evt_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`, object: "event", type, created, livemode: false, data: { object } }) as unknown as Stripe.Event;
    return [
      ev("checkout.session.completed", {
        object: "checkout.session", id: s.id, mode: "subscription", client_reference_id: s.account_id,
        customer, subscription, currency: "aud", amount_total: amount, metadata: meta, payment_status: "paid",
      }),
      ev("invoice.paid", {
        object: "invoice", id: `in_demo_${created}`, customer, currency: "aud",
        amount_paid: amount, total_excluding_tax: exGst(amount), period_start: created,
        parent: { type: "subscription_details", subscription_details: { subscription, metadata: meta } },
      }),
    ];
  }
}

export function signPayload(payload: string, secret: string) {
  return offlineStripe.webhooks.generateTestHeaderString({ payload, secret });
}

export function verifyWebhook(rawBody: Buffer | string, signature: string | undefined, secret: string): Stripe.Event {
  if (!signature) throw new Error("missing Stripe-Signature header");
  return offlineStripe.webhooks.constructEvent(rawBody, signature, secret);
}

function resolveAccount(db: DB, obj: Record<string, any>): Account | undefined {
  const id =
    obj.metadata?.account_id ??
    obj.client_reference_id ??
    obj.parent?.subscription_details?.metadata?.account_id;
  if (id) return getAccount(db, id);
  if (obj.customer) return db.prepare("SELECT * FROM accounts WHERE stripe_customer_id = ?").get(obj.customer) as Account | undefined;
  return undefined;
}

const STATUS_MAP: Record<string, Account["status"]> = {
  active: "active",
  trialing: "trialing",
  past_due: "past_due",
  unpaid: "past_due",
  canceled: "canceled",
  incomplete_expired: "canceled",
};

/**
 * Apply a verified Stripe event to entitlements. Idempotent: Stripe retries
 * and may deliver out of order, so every event id is processed once.
 */
export function applyStripeEvent(db: DB, event: Stripe.Event): "applied" | "duplicate" | "ignored" {
  const seen = db.prepare("SELECT 1 FROM webhook_events WHERE id = ?").get(event.id);
  if (seen) return "duplicate";
  const obj = event.data.object as unknown as Record<string, any>;
  const acct = resolveAccount(db, obj);
  let outcome: "applied" | "ignored" = "ignored";

  const tx = db.transaction(() => {
    if (!acct) return;
    switch (event.type) {
      case "checkout.session.completed": {
        const plan = (obj.metadata?.plan ?? "pro") as PlanId;
        setPlan(db, acct.id, plan, "active", { customerId: obj.customer, subscriptionId: obj.subscription });
        trackFunnel(db, acct.id, "converted", { plan, via: "checkout" });
        outcome = "applied";
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated": {
        const plan = (obj.metadata?.plan ?? acct.plan) as PlanId;
        const status = STATUS_MAP[obj.status] ?? acct.status;
        setPlan(db, acct.id, plan, status, { customerId: obj.customer, subscriptionId: obj.id });
        outcome = "applied";
        break;
      }
      case "customer.subscription.deleted": {
        setPlan(db, acct.id, "free", "canceled");
        trackFunnel(db, acct.id, "churned", { plan: acct.plan });
        outcome = "applied";
        break;
      }
      case "invoice.payment_failed": {
        setPlan(db, acct.id, acct.plan, "past_due");
        outcome = "applied";
        break;
      }
      case "invoice.paid": {
        recordRevenue(db, acct, obj.amount_paid ?? 0, obj.total_excluding_tax ?? exGst(obj.amount_paid ?? 0));
        outcome = "applied";
        break;
      }
    }
  });
  tx();
  db.prepare("INSERT INTO webhook_events (id, type, processed_at) VALUES (?, ?, ?)").run(event.id, event.type, nowIso());
  return outcome;
}

/** Book a paid invoice as MRR and, for partner-sourced accounts, a settlement line. */
export function recordRevenue(db: DB, acct: Account, paidCents: number, netCents: number, month = monthKey()) {
  const plan = acct.plan;
  db.prepare(
    `INSERT INTO revenue_months (account_id, month, plan, mrr_cents) VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, month) DO UPDATE SET plan = excluded.plan, mrr_cents = excluded.mrr_cents`,
  ).run(acct.id, month, plan, netCents);
  if (!acct.partner_id) return;
  const partner = db.prepare("SELECT * FROM partners WHERE id = ?").get(acct.partner_id) as
    | { id: string; model: "reseller" | "referral"; wholesale_discount: number; rev_share: number }
    | undefined;
  if (!partner) return;
  // Reseller: the partner paid us wholesale and keeps the margin it sets on top.
  // Referral: the client paid us retail and the partner earns a share for 12 months.
  const net = partner.model === "reseller" ? Math.round(netCents * (1 - partner.wholesale_discount)) : netCents;
  const earnings =
    partner.model === "reseller"
      ? netCents - net
      : withinRevShareWindow(acct.created_at, month)
        ? Math.round(netCents * partner.rev_share)
        : 0;
  db.prepare(
    `INSERT INTO partner_ledger (partner_id, account_id, period, retail_cents, net_revenue_cents, partner_earnings_cents)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(partner_id, account_id, period) DO UPDATE SET retail_cents = excluded.retail_cents,
       net_revenue_cents = excluded.net_revenue_cents, partner_earnings_cents = excluded.partner_earnings_cents`,
  ).run(partner.id, acct.id, month, paidCents, partner.model === "reseller" ? net : netCents - earnings, earnings);
}

function withinRevShareWindow(createdAt: string, month: string) {
  const start = new Date(createdAt);
  const [y, m] = month.split("-").map(Number);
  const months = (y - start.getUTCFullYear()) * 12 + (m - 1 - start.getUTCMonth());
  return months < PARTNER_DEFAULTS.revShareMonths;
}

/**
 * Flush unreported billable calls: one meter event per account per flush,
 * keyed so a retry after a crash can't double-bill.
 */
export async function flushUsage(db: DB, billing: BillingProvider): Promise<number> {
  const rows = db
    .prepare("SELECT account_id, COUNT(*) AS n, MAX(id) AS max_id FROM usage_events WHERE billable = 1 AND reported = 0 GROUP BY account_id")
    .all() as { account_id: string; n: number; max_id: number }[];
  let total = 0;
  for (const r of rows) {
    const acct = getAccount(db, r.account_id);
    if (!acct) continue;
    await billing.reportUsage(acct, r.n, `usage_${r.account_id}_${r.max_id}`);
    db.prepare("UPDATE usage_events SET reported = 1 WHERE account_id = ? AND billable = 1 AND reported = 0 AND id <= ?").run(r.account_id, r.max_id);
    const month = monthKey();
    const calls = db
      .prepare("SELECT COUNT(*) AS n FROM usage_events WHERE account_id = ? AND outcome = 'ok' AND substr(created_at,1,7) = ?")
      .get(acct.id, month) as { n: number };
    const plan = PLANS[acct.plan];
    const overCents = Math.round(Math.max(0, calls.n - plan.includedCalls) * plan.overageCentsPerCall);
    db.prepare(
      `INSERT INTO revenue_months (account_id, month, plan, mrr_cents, usage_cents, calls) VALUES (?, ?, ?, 0, ?, ?)
       ON CONFLICT(account_id, month) DO UPDATE SET usage_cents = excluded.usage_cents, calls = excluded.calls`,
    ).run(acct.id, month, acct.plan, exGst(overCents), calls.n);
    total += r.n;
  }
  return total;
}

export function createBilling(cfg: Config, db: DB): BillingProvider {
  return cfg.demoBilling ? new DemoBilling(cfg, db) : new StripeBilling(cfg, db);
}
