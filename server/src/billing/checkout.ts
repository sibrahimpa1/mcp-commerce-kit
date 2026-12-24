import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import type { DB } from "../db.js";
import { accountNow, addMonths, type Account } from "../accounts.js";
import { envFor } from "./subscriptions.js";
import { planPrice, previewChange, type InvoiceLine } from "./lifecycle.js";
import { PLANS, exGst, type PlanId } from "./plans.js";

/**
 * What an upgrade link sells, worked out from the account as it is now. The
 * page and the payment both ask, so a link opened twice, an old tab or a plan
 * changed in between can't charge for something the customer already has.
 */
export interface Quote { kind: "start" | "change" | "overdue"; plan: PlanId; lines: InvoiceLine[]; totalCents: number }

export const isPaying = (a: Account) => a.status === "active" && a.plan !== "free";
/** Already on this plan or a larger one, with nothing to pay. */
export const covers = (a: Account, plan: PlanId) => isPaying(a) && PLANS[a.plan].monthlyCents >= PLANS[plan].monthlyCents;

export function quote(db: DB, a: Account, plan: PlanId): Quote | null {
  const { rate } = envFor(db, a);
  if (a.status === "past_due") {
    const open = db.prepare("SELECT lines FROM billing_invoices WHERE account_id = ? AND status = 'open' ORDER BY id").all(a.id) as { lines: string }[];
    const lines = open.length ? open.flatMap((i) => JSON.parse(i.lines) as InvoiceLine[]) : [{ label: `${PLANS[a.plan].name}, monthly`, cents: planPrice(a.plan, rate) }];
    return { kind: "overdue", plan: a.plan, lines, totalCents: lines.reduce((n, l) => n + l.cents, 0) };
  }
  if (covers(a, plan)) return null;
  const p = previewChange(a, plan, accountNow(a), rate);
  return { kind: isPaying(a) ? "change" : "start", plan, lines: p.lines, totalCents: p.dueNowCents };
}

/** Demo billing: what the customer's payment changes on our side, next to the events below. */
export function settle(db: DB, a: Account, q: Quote) {
  const credit = q.kind === "overdue" ? 0 : -(q.lines.find((l) => l.label === "Account credit")?.cents ?? 0);
  db.prepare("UPDATE accounts SET card = 'ok', balance_cents = balance_cents - ? WHERE id = ?").run(credit, a.id);
}

const REASON = { start: "subscription_create", change: "subscription_update", overdue: "subscription_cycle" } as const;

/** The events Stripe would send for this payment. */
export function checkoutEvents(sessionId: string, a: Account, q: Quote, now = new Date()): Stripe.Event[] {
  const suffix = sessionId.slice(8);
  const starting = q.kind === "start";
  const customer = a.stripe_customer_id ?? `cus_demo_${a.id.slice(5)}`;
  const subscription = (!starting && a.stripe_subscription_id) || `sub_demo_${suffix}`;
  const created = Math.floor(now.getTime() / 1000);
  const seconds = (iso: string | null | undefined, otherwise: Date) => Math.floor((iso ? Date.parse(iso) : otherwise.getTime()) / 1000);
  const metadata = { account_id: a.id, plan: q.plan };
  const ev = (type: string, object: Record<string, unknown>) =>
    ({ id: `evt_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`, object: "event", type, created, livemode: false, data: { object } }) as unknown as Stripe.Event;
  // A plan change or a late payment keeps the billing period to the millisecond, so it isn't sent again.
  const period = starting ? { current_period_start: created, current_period_end: seconds(null, addMonths(new Date(created * 1000), 1)) } : {};
  return [
    ev(starting ? "customer.subscription.created" : "customer.subscription.updated", {
      object: "subscription", id: subscription, customer, status: "active", metadata, cancel_at_period_end: false,
      items: { data: [{ price: { metadata: { plan: q.plan } }, ...period }] },
    }),
    ...(starting
      ? [ev("checkout.session.completed", { object: "checkout.session", id: sessionId, mode: "subscription", client_reference_id: a.id, customer, subscription, currency: "aud", amount_total: q.totalCents, metadata, payment_status: "paid" })]
      : []),
    ev("invoice.paid", {
      object: "invoice", id: `in_demo_${suffix}`, customer, currency: "aud", billing_reason: REASON[q.kind],
      total: q.totalCents, amount_paid: q.totalCents, total_excluding_tax: exGst(q.totalCents), period_start: seconds(starting ? null : a.period_start, now),
      lines: { data: q.lines.map((l) => ({ description: l.label, amount: l.cents })) },
      parent: { type: "subscription_details", subscription_details: { subscription, metadata } },
    }),
  ];
}
