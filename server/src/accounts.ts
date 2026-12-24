import { randomUUID } from "node:crypto";
import { nowIso, type DB } from "./db.js";
import { spentCents, type Access } from "./billing/entitlements.js";
import { PLANS, TRIAL_DAYS, TRIAL_PLAN, type PlanId } from "./billing/plans.js";

export interface Account {
  id: string;
  email: string;
  business_name: string | null;
  plan: PlanId;
  status: "free" | "trialing" | "active" | "past_due" | "canceled";
  region: string;
  channel: "marketplace" | "direct" | "partner";
  partner_id: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  trial_ends_at: string | null;
  period_start: string;
  /** Set once Stripe (or the demo engine) has told us the billing period. */
  period_end?: string | null;
  /** `created` of the newest subscription event applied, in epoch seconds. */
  stripe_event_at?: number | null;
  ended_subscription_id?: string | null;
  grace_ends_at?: string | null;
  /** Bumped by every change, so a console edit can't overwrite one that arrived meanwhile. */
  version?: number;
  anchor_day?: number | null;
  cancel_at_period_end?: number;
  pending_plan?: PlanId | null;
  card?: "ok" | "declined";
  dunning_attempt?: number;
  /** Credit owed to the customer, taken off the next invoice. */
  balance_cents?: number;
  /** The most extra calls may cost in one billing period. Null: no limit. */
  spend_limit_cents?: number | null;
  /** Frozen "now" for this account (demo billing only). */
  test_clock?: string | null;
  clock_snapshot?: string | null;
  synthetic: number;
  created_at: string;
}

/** How long a paid plan keeps working after a failed payment. */
export const GRACE_DAYS = 7;

export type FunnelEvent =
  | "installed"
  | "first_call"
  | "activated"
  | "upgrade_prompt"
  | "trial_started"
  | "checkout_started"
  | "converted"
  | "churned";

export function getAccount(db: DB, id: string): Account | undefined {
  return db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as Account | undefined;
}

export function findAccountByEmail(db: DB, email: string): Account | undefined {
  return db.prepare("SELECT * FROM accounts WHERE email = ? AND synthetic = 0").get(email.toLowerCase()) as
    | Account
    | undefined;
}

export function createAccount(
  db: DB,
  a: { email: string; businessName?: string; region?: string; channel?: Account["channel"]; partnerId?: string },
): Account {
  const id = `acct_${randomUUID().slice(0, 12)}`;
  const ts = nowIso();
  db.prepare(
    `INSERT INTO accounts (id, email, business_name, region, channel, partner_id, period_start, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, a.email.toLowerCase(), a.businessName ?? null, a.region ?? "AU", a.channel ?? "marketplace", a.partnerId ?? null, ts, ts);
  return getAccount(db, id)!;
}

export function trackFunnel(db: DB, accountId: string, type: FunnelEvent, meta?: Record<string, unknown>, at = nowIso()) {
  db.prepare("INSERT OR IGNORE INTO funnel_events (account_id, type, meta, created_at) VALUES (?, ?, ?, ?)").run(
    accountId,
    type,
    meta ? JSON.stringify(meta) : null,
    at,
  );
}

export function hasFunnelEvent(db: DB, accountId: string, type: FunnelEvent): boolean {
  return !!db.prepare("SELECT 1 FROM funnel_events WHERE account_id = ? AND type = ?").get(accountId, type);
}

/** The account's own "now": its test clock when one is set. */
export const accountNow = (acct: Pick<Account, "test_clock">) => (acct.test_clock ? new Date(acct.test_clock) : new Date());

/** Same day next month, clamped to the month's length: 31 Jan, 28 Feb, 31 Mar. */
export function addMonths(from: Date, months: number, anchorDay = from.getUTCDate()): Date {
  const d = new Date(from);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(anchorDay, last));
  return d;
}

/**
 * The window the call allowance applies to: the billing period on a paid plan,
 * the calendar month (UTC) otherwise. If the renewal notice is late the window
 * still rolls over on time.
 */
export function usageWindow(acct: Account, now = accountNow(acct)): { start: Date; end: Date } {
  if ((acct.status === "active" || acct.status === "past_due") && acct.plan !== "free") {
    const anchor = acct.anchor_day ?? new Date(acct.period_start).getUTCDate();
    let start = new Date(acct.period_start);
    let end = acct.period_end ? new Date(acct.period_end) : addMonths(start, 1, anchor);
    for (let i = 0; end <= now && i < 1200; i++) { start = end; end = addMonths(start, 1, anchor); }
    return { start, end };
  }
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { start, end: addMonths(start, 1) };
}

/** Calls served in a window. Calls paid for by a credit don't use up the allowance. */
export function callsBetween(db: DB, accountId: string, start: Date, end: Date): number {
  const a = start.toISOString(), b = end.toISOString();
  const { n } = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM usage_events WHERE account_id = ?1 AND outcome = 'ok' AND rule_id IS NULL AND created_at >= ?2 AND created_at < ?3)
            + (SELECT COALESCE(SUM(calls), 0) FROM usage_daily WHERE account_id = ?1 AND day >= substr(?2, 1, 10) AND day < substr(?3, 1, 10)) AS n`,
    )
    .get(accountId, a, b) as { n: number };
  return n;
}

/** The part of `callsBetween` that a plan at no charge paid for: allowed, counted, never invoiced. */
export function compedBetween(db: DB, accountId: string, start: Date, end: Date): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM usage_events WHERE account_id = ? AND outcome = 'ok' AND paid_by = 'comp' AND created_at >= ? AND created_at < ?").get(accountId, start.toISOString(), end.toISOString()) as { n: number }).n;
}

/**
 * The plan whose entitlements apply right now. A trial grants Pro until it
 * ends; a failed payment keeps the paid plan during a 7-day grace period so a
 * card problem never breaks the user's conversation mid-task.
 */
export function effectivePlan(acct: Account, now = accountNow(acct)): PlanId {
  if (acct.status === "trialing") {
    return acct.trial_ends_at && new Date(acct.trial_ends_at) > now ? TRIAL_PLAN : "free";
  }
  if (acct.status === "active") return acct.plan;
  if (acct.status === "past_due") {
    const graceEnds = acct.grace_ends_at ? new Date(acct.grace_ends_at) : new Date(Date.parse(acct.period_start) + GRACE_DAYS * 86_400_000);
    return now < graceEnds ? acct.plan : "free";
  }
  return "free";
}

export function monthKey(d = new Date()) {
  return d.toISOString().slice(0, 7);
}

/** Calls used of the current allowance. */
export function callsUsed(db: DB, acct: Account, now = accountNow(acct)): number {
  const { start, end } = usageWindow(acct, now);
  return callsBetween(db, acct.id, start, end);
}

export function startTrial(db: DB, accountId: string): Account {
  const now = accountNow(getAccount(db, accountId)!);
  const ends = new Date(now);
  ends.setUTCDate(ends.getUTCDate() + TRIAL_DAYS);
  db.prepare("UPDATE accounts SET status = 'trialing', plan = ?, trial_ends_at = ?, version = version + 1 WHERE id = ?").run(
    TRIAL_PLAN,
    ends.toISOString(),
    accountId,
  );
  trackFunnel(db, accountId, "trial_started", { plan: TRIAL_PLAN, days: TRIAL_DAYS }, now.toISOString());
  return getAccount(db, accountId)!;
}

export function setPlan(
  db: DB,
  accountId: string,
  plan: PlanId,
  status: Account["status"],
  stripe?: { customerId?: string | null; subscriptionId?: string | null; periodStart?: string; periodEnd?: string },
) {
  db.prepare(
    `UPDATE accounts SET plan = ?, status = ?,
       stripe_customer_id = COALESCE(?, stripe_customer_id),
       stripe_subscription_id = COALESCE(?, stripe_subscription_id),
       grace_ends_at = CASE WHEN ? != 'past_due' THEN NULL WHEN status = 'past_due' THEN grace_ends_at ELSE ? END,
       period_start = COALESCE(?, CASE WHEN ? = 'active' AND status NOT IN ('active','past_due') THEN ? ELSE period_start END),
       version = version + 1,
       dunning_attempt = CASE WHEN ? = 'past_due' THEN MAX(1, dunning_attempt) ELSE 0 END,
       cancel_at_period_end = CASE WHEN ? = 'active' THEN cancel_at_period_end ELSE 0 END,
       pending_plan = CASE WHEN ? = 'active' AND plan = ? THEN pending_plan END,
       anchor_day = CASE WHEN ? = 'active' AND status NOT IN ('active','past_due') THEN CAST(strftime('%d', COALESCE(?, 'now')) AS INTEGER) ELSE anchor_day END,
       period_end = COALESCE(?, CASE WHEN ? IN ('active','past_due') AND status IN ('active','past_due') THEN period_end END)
     WHERE id = ?`,
  ).run(
    plan, status, stripe?.customerId ?? null, stripe?.subscriptionId ?? null,
    status, new Date(Date.now() + GRACE_DAYS * 86_400_000).toISOString(),
    stripe?.periodStart ?? null, status, nowIso(),
    status, status, status, plan, status, stripe?.periodStart ?? null, stripe?.periodEnd ?? null, status, accountId,
  );
}

export function planSummary(acct: Account, access: Access, used: number, comped = 0) {
  return {
    extraCalls: { spentCents: spentCents(access, used, comped), limitCents: acct.spend_limit_cents ?? null, charged: access.billedPlan !== "free" },
    plan: access.plan,
    planName: PLANS[access.plan].name,
    status: acct.status,
    trialEndsAt: acct.status === "trialing" ? acct.trial_ends_at : null,
    callsUsed: used,
    callsIncluded: access.included,
    hardCap: access.hardCap,
    credits: access.credits.reduce((n, c) => n + c.left, 0),
    resetsAt: usageWindow(acct).end.toISOString(),
  };
}
