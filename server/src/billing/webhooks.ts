import Stripe from "stripe";
import { nowIso, type DB } from "../db.js";
import { getAccount, monthKey, setPlan, trackFunnel, type Account } from "../accounts.js";
import { PLANS, exGst, type PlanId } from "./plans.js";
import { recordRevenue } from "./revenue.js";

// Only for the signature helpers, which are pure crypto and never call the network.
const offlineStripe = new Stripe("sk_test_offline_signature_helpers_only");

export function signPayload(payload: string, secret: string) {
  return offlineStripe.webhooks.generateTestHeaderString({ payload, secret });
}

export function verifyWebhook(rawBody: Buffer | string, signature: string | undefined, secret: string): Stripe.Event {
  if (!signature) throw new Error("missing Stripe-Signature header");
  const event = offlineStripe.webhooks.constructEvent(rawBody, signature, secret);
  if (event.livemode) throw new Error("live-mode events are refused");
  return event;
}

function resolveAccount(db: DB, obj: Record<string, any>): Account | undefined {
  const id = obj.metadata?.account_id ?? obj.client_reference_id ?? obj.parent?.subscription_details?.metadata?.account_id;
  if (typeof id === "string") return getAccount(db, id);
  const customer = typeof obj.customer === "string" ? obj.customer : obj.customer?.id;
  if (customer) return db.prepare("SELECT * FROM accounts WHERE stripe_customer_id = ?").get(customer) as Account | undefined;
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
 * The plan a subscription is on. The price wins over the subscription's own
 * metadata: a change made in Stripe's customer portal swaps the price and
 * leaves the metadata from the first checkout behind.
 */
function planOf(obj: Record<string, any>): PlanId | undefined {
  const items: any[] = obj.items?.data ?? [];
  const candidates = [...items.map((i) => i?.price?.metadata?.plan), obj.metadata?.plan];
  return candidates.find((p): p is PlanId => typeof p === "string" && Object.hasOwn(PLANS, p) && p !== "free");
}

const iso = (seconds: unknown) => (typeof seconds === "number" ? new Date(seconds * 1000).toISOString() : undefined);

export type ApplyOutcome = "applied" | "duplicate" | "ignored" | "stale" | "unmatched";
export interface ApplyResult { outcome: ApplyOutcome; detail?: string; accountId?: string }

/**
 * Apply a verified Stripe event to entitlements, in one transaction with its
 * idempotency record. Three rules make retries and reordering safe:
 *  - an event id is applied once;
 *  - a state change older than the newest one applied is dropped ("stale");
 *  - a subscription that has ended stays ended, and events for a subscription
 *    the account has since replaced don't touch the new one.
 * An event whose account we don't know is NOT marked as seen, so it can be
 * applied later (Stripe can deliver before our own record exists).
 */
export function applyEvent(db: DB, event: Stripe.Event): ApplyResult {
  return db.transaction((): ApplyResult => {
    if (db.prepare("SELECT 1 FROM webhook_events WHERE id = ?").get(event.id)) return { outcome: "duplicate", accountId: resolveAccount(db, event.data.object as any)?.id };
    const obj = event.data.object as unknown as Record<string, any>;
    const acct = resolveAccount(db, obj);
    if (!acct) return HANDLED.has(event.type) ? { outcome: "unmatched", detail: "no matching account" } : done(db, event, { outcome: "ignored", detail: "event type not used" });
    return done(db, event, { accountId: acct.id, ...change(db, event, obj, acct) });
  })();
}

function done(db: DB, event: Stripe.Event, r: ApplyResult): ApplyResult {
  db.prepare("INSERT INTO webhook_events (id, type, processed_at) VALUES (?, ?, ?)").run(event.id, event.type, nowIso());
  return r;
}

const HANDLED = new Set(["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "invoice.payment_failed", "invoice.paid"]);

function change(db: DB, event: Stripe.Event, obj: Record<string, any>, acct: Account): Omit<ApplyResult, "accountId"> {
  if (event.type === "invoice.paid") {
    invoicePaid(db, event, obj, acct);
    return { outcome: "applied" };
  }
  if (!HANDLED.has(event.type)) return { outcome: "ignored", detail: "event type not used" };

  const subscription: string | undefined =
    event.type === "checkout.session.completed" ? obj.subscription : event.type.startsWith("customer.subscription.") ? obj.id : obj.parent?.subscription_details?.subscription;
  if (subscription && subscription === acct.ended_subscription_id) return { outcome: "stale", detail: "subscription already ended" };
  if (acct.stripe_event_at != null && event.created < acct.stripe_event_at) return { outcome: "stale", detail: "older than the last change applied" };

  const other = subscription && acct.stripe_subscription_id && subscription !== acct.stripe_subscription_id;
  switch (event.type) {
    case "checkout.session.completed": {
      if (obj.payment_status === "unpaid") return { outcome: "ignored", detail: "payment not completed" };
      const plan = planOf(obj) ?? "pro";
      setPlan(db, acct.id, plan, "active", { customerId: obj.customer, subscriptionId: obj.subscription });
      trackFunnel(db, acct.id, "converted", { plan, via: "checkout" });
      break;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated": {
      if (obj.status === "incomplete" || (obj.status === "incomplete_expired" && subscription !== acct.stripe_subscription_id)) return { outcome: "ignored", detail: "first payment not completed" };
      // A second subscription only takes over once it is paid for.
      if (other && ["active", "past_due"].includes(acct.status) && obj.status !== "active" && obj.status !== "trialing") return { outcome: "ignored", detail: "not the account's current subscription" };
      const item = obj.items?.data?.[0];
      setPlan(db, acct.id, planOf(obj) ?? acct.plan, STATUS_MAP[obj.status] ?? acct.status, {
        customerId: obj.customer,
        subscriptionId: obj.id,
        periodStart: iso(item?.current_period_start ?? obj.current_period_start),
        periodEnd: iso(item?.current_period_end ?? obj.current_period_end),
      });
      if (typeof obj.cancel_at_period_end === "boolean") db.prepare("UPDATE accounts SET cancel_at_period_end = ? WHERE id = ?").run(obj.cancel_at_period_end ? 1 : 0, acct.id);
      break;
    }
    case "customer.subscription.deleted": {
      if (other) return { outcome: "ignored", detail: "not the account's current subscription" };
      setPlan(db, acct.id, "free", "canceled");
      db.prepare("UPDATE accounts SET ended_subscription_id = COALESCE(?, stripe_subscription_id), stripe_subscription_id = NULL WHERE id = ?").run(subscription ?? null, acct.id);
      trackFunnel(db, acct.id, "churned", { plan: acct.plan });
      break;
    }
    case "invoice.payment_failed": {
      if (other) return { outcome: "ignored", detail: "not the account's current subscription" };
      // The first charge of a new checkout failing is not a lapsed customer.
      if (acct.status !== "active" && acct.status !== "past_due") return { outcome: "ignored", detail: "account has no paid plan" };
      setPlan(db, acct.id, acct.plan, "past_due");
      break;
    }
  }
  db.prepare("UPDATE accounts SET stripe_event_at = ? WHERE id = ?").run(event.created, acct.id);
  return { outcome: "applied" };
}

const INVOICE_KIND: Record<string, "start" | "renewal" | "change"> = { subscription_create: "start", subscription_cycle: "renewal", subscription_update: "change" };

/**
 * Keep the invoice for the account page and book the month it was paid in. The
 * monthly figure is the plan's price, not the amount: a proration, a credit or
 * extra calls on the invoice don't change what the subscription is worth.
 */
function invoicePaid(db: DB, event: Stripe.Event, obj: Record<string, any>, acct: Account) {
  const details = obj.parent?.subscription_details;
  const total: number = obj.total ?? obj.amount_paid ?? 0;
  const current = acct.plan !== "free" && acct.stripe_subscription_id === details?.subscription;
  const plan = current ? acct.plan : planOf({ metadata: details?.metadata }) ?? acct.plan;
  if (total > 0) {
    const list = PLANS[plan].monthlyCents;
    recordRevenue(db, { ...acct, plan }, list, exGst(list), monthKey(new Date(event.created * 1000)));
  }
  const kind = INVOICE_KIND[obj.billing_reason];
  if (!kind) return;
  const settled = kind === "renewal" ? Number(db.prepare("UPDATE billing_invoices SET status = 'paid' WHERE account_id = ? AND status = 'open'").run(acct.id).changes) : 0;
  if (!settled) {
    const lines = ((obj.lines?.data ?? []) as { description?: string; amount?: number }[]).map((l) => ({ label: String(l.description ?? PLANS[plan].name).slice(0, 200), cents: Number(l.amount) || 0 }));
    db.prepare("INSERT INTO billing_invoices (account_id, kind, status, lines, total_cents, created_at) VALUES (?, ?, 'paid', ?, ?, ?)").run(
      acct.id, kind, JSON.stringify(lines.length ? lines : [{ label: `${PLANS[plan].name}, monthly`, cents: total }]), total, new Date(event.created * 1000).toISOString());
  }
  // An undo of an earlier change must not void this one.
  db.prepare("UPDATE accounts SET version = version + 1 WHERE id = ?").run(acct.id);
}

export function applyStripeEvent(db: DB, event: Stripe.Event): ApplyOutcome {
  return applyEvent(db, event).outcome;
}

export interface Delivery { id: number; outcome: ApplyOutcome | "rejected" | "failed"; detail?: string }

/** Verify, apply and record one arrival. `failed` means the caller should answer 5xx so Stripe retries. */
export function receiveWebhook(db: DB, rawBody: Buffer | string, signature: string | undefined, secret: string, source: "stripe" | "demo" | "replay" = "stripe", replayOf?: number): Delivery {
  let event: Stripe.Event;
  try {
    event = verifyWebhook(rawBody, signature, secret);
  } catch (e) {
    // Unverified: keep the fact, never the content.
    const detail = /live-mode/.test((e as Error).message) ? "live-mode event" : signature ? "signature does not match" : "no signature";
    return { id: record(db, { type: "unverified", source, outcome: "rejected", detail }), outcome: "rejected", detail };
  }
  let r: ApplyResult | { outcome: "failed"; detail: string; accountId?: string };
  try {
    r = applyEvent(db, event);
  } catch (e) {
    console.error(`[webhook] ${event.type} ${event.id}:`, (e as Error).message);
    r = { outcome: "failed", detail: "handler error" };
  }
  const id = record(db, {
    eventId: event.id, type: event.type, accountId: r.accountId, created: event.created, source, outcome: r.outcome, detail: r.detail,
    payload: rawBody.toString(), replayOf,
  });
  return { id, outcome: r.outcome, detail: r.detail };
}

function record(db: DB, d: { eventId?: string; type: string; accountId?: string; created?: number; source: string; outcome: string; detail?: string; payload?: string; replayOf?: number }): number {
  const r = db
    .prepare("INSERT INTO webhook_deliveries (event_id, type, account_id, event_created, received_at, source, outcome, detail, payload, replay_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(d.eventId ?? null, d.type, d.accountId ?? null, d.created ?? null, nowIso(), d.source, d.outcome, d.detail ?? null, d.payload ?? null, d.replayOf ?? null);
  return Number(r.lastInsertRowid);
}
