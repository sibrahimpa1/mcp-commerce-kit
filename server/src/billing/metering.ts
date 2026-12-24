import { randomUUID } from "node:crypto";
import { nowIso, type DB } from "../db.js";
import { addMonths, callsBetween, compedBetween, getAccount, monthKey } from "../accounts.js";
import { PLANS, exGst, type PlanId } from "./plans.js";
import type { BillingProvider } from "./stripe.js";

/**
 * Metering outbox. Billable calls are first grouped into batches (one account,
 * one UTC day) and written down, and only then sent. The batch id is the
 * Stripe meter event identifier, so a retry after a timeout or a crash repeats
 * the same identifier and Stripe counts it once.
 *
 * Stripe only promises that de-duplication for 24 hours. A batch that has been
 * failing for longer is `held`: sending it again could bill twice, so it waits
 * for reconciliation.
 */
const DEDUPE_WINDOW_MS = 24 * 3_600_000;
const MAX_BACKOFF_MS = 3_600_000;

export interface MeterBatch {
  id: string; account_id: string; day: string; usage_at: string; calls: number;
  state: "pending" | "sent" | "held" | "no_customer" | "partner";
  attempts: number; last_error: string | null; next_attempt_at: string; first_attempt_at: string | null; created_at: string; sent_at: string | null;
}

/** Close all unbatched billable calls into batches. Returns how many batches were written. */
export function closeBatches(db: DB, now = nowIso()): number {
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT account_id, substr(created_at, 1, 10) AS day, COUNT(*) AS n, MAX(id) AS max_id, MAX(created_at) AS usage_at
         FROM usage_events WHERE billable = 1 AND reported = 0 AND batch_id IS NULL GROUP BY account_id, day`,
      )
      .all() as { account_id: string; day: string; n: number; max_id: number; usage_at: string }[];
    for (const r of rows) {
      const id = `mtr_${randomUUID().replace(/-/g, "")}`;
      db.prepare("INSERT INTO meter_batches (id, account_id, day, usage_at, calls, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, r.account_id, r.day, r.usage_at, r.n, now, now);
      db.prepare(
        "UPDATE usage_events SET batch_id = ? WHERE account_id = ? AND billable = 1 AND reported = 0 AND batch_id IS NULL AND substr(created_at, 1, 10) = ? AND id <= ?",
      ).run(id, r.account_id, r.day, r.max_id);
    }
    return rows.length;
  })();
}

const running = new WeakSet<DB>();

/** Send everything that is due. One account failing never blocks the others. Returns the calls delivered. */
export async function flushUsage(db: DB, billing: BillingProvider, now = () => new Date()): Promise<number> {
  if (running.has(db)) return 0; // the previous flush is still waiting on the network
  running.add(db);
  try {
    closeBatches(db, now().toISOString());
    const due = db
      .prepare("SELECT * FROM meter_batches WHERE state IN ('pending','no_customer') AND next_attempt_at <= ? ORDER BY created_at LIMIT 500")
      .all(now().toISOString()) as MeterBatch[];
    let total = 0;
    for (const b of due) if (await sendBatch(db, billing, b, now())) total += b.calls;
    return total;
  } finally {
    running.delete(db);
  }
}

export async function sendBatch(db: DB, billing: BillingProvider, b: MeterBatch, now = new Date()): Promise<boolean> {
  const acct = getAccount(db, b.account_id);
  if (!acct) return false;
  const later = (ms: number) => new Date(now.getTime() + ms).toISOString();

  if (billing.mode === "stripe-test" && !acct.stripe_customer_id) {
    // A reseller's client has no Stripe customer by design: its usage is settled with the partner.
    const reseller = acct.partner_id && (db.prepare("SELECT model FROM partners WHERE id = ?").get(acct.partner_id) as { model: string } | undefined)?.model === "reseller";
    db.prepare("UPDATE meter_batches SET state = ?, next_attempt_at = ? WHERE id = ?").run(reseller ? "partner" : "no_customer", later(MAX_BACKOFF_MS), b.id);
    return false;
  }
  if (b.first_attempt_at && now.getTime() - Date.parse(b.first_attempt_at) > DEDUPE_WINDOW_MS) {
    db.prepare("UPDATE meter_batches SET state = 'held' WHERE id = ?").run(b.id);
    return false;
  }
  db.prepare("UPDATE meter_batches SET state = 'pending', attempts = attempts + 1, first_attempt_at = COALESCE(first_attempt_at, ?) WHERE id = ?").run(now.toISOString(), b.id);
  try {
    await billing.reportUsage(acct, b.calls, b.id, new Date(b.usage_at));
  } catch (e) {
    const wait = Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** b.attempts);
    db.prepare("UPDATE meter_batches SET last_error = ?, next_attempt_at = ? WHERE id = ?").run(String((e as Error).message).slice(0, 300), later(wait), b.id);
    return false;
  }
  db.transaction(() => {
    db.prepare("UPDATE meter_batches SET state = 'sent', sent_at = ?, last_error = NULL WHERE id = ?").run(now.toISOString(), b.id);
    db.prepare("UPDATE usage_events SET reported = 1 WHERE batch_id = ?").run(b.id);
    rollUpMonth(db, b.account_id, b.usage_at.slice(0, 7));
  })();
  return true;
}

/** Calls and overage revenue for the month the usage happened in, not the month it was sent. */
export function rollUpMonth(db: DB, accountId: string, month = monthKey()) {
  const acct = getAccount(db, accountId)!;
  const start = new Date(`${month}-01T00:00:00Z`);
  const n = callsBetween(db, accountId, start, addMonths(start, 1));
  // The plan of that month, which a cancellation or a change since then doesn't rewrite.
  const booked = db.prepare("SELECT plan FROM revenue_months WHERE account_id = ? AND month = ?").get(accountId, month) as { plan: PlanId } | undefined;
  const plan = PLANS[booked && booked.plan !== "free" ? booked.plan : acct.plan];
  const billed = n - compedBetween(db, accountId, start, addMonths(start, 1));
  const overCents = Math.round(Math.max(0, billed - plan.includedCalls) * plan.overageCentsPerCall);
  db.prepare(
    `INSERT INTO revenue_months (account_id, month, plan, mrr_cents, usage_cents, calls) VALUES (?, ?, ?, 0, ?, ?)
     ON CONFLICT(account_id, month) DO UPDATE SET usage_cents = excluded.usage_cents, calls = excluded.calls`,
  ).run(accountId, month, acct.plan, exGst(overCents), n);
}

/** After a crash: a call that never finished is neither counted nor billed. Run once at start. */
export function recoverUsage(db: DB): number {
  return Number(db.prepare("UPDATE usage_events SET outcome = 'error', billable = 0, reported = 0 WHERE reported = 2").run().changes);
}

/** Fold billed usage older than 90 days into one row per account and day. */
export function foldOldUsage(db: DB, now = new Date()) {
  const before = `${new Date(now.getTime() - 90 * 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z`;
  db.transaction(() => {
    const where = "created_at < ? AND rule_id IS NULL AND NOT (billable = 1 AND reported != 1)";
    db.prepare(
      `INSERT INTO usage_daily (account_id, day, calls) SELECT account_id, substr(created_at, 1, 10), COUNT(*) FROM usage_events WHERE ${where} AND outcome = 'ok' GROUP BY 1, 2
       ON CONFLICT(account_id, day) DO UPDATE SET calls = calls + excluded.calls`,
    ).run(before);
    db.prepare(`DELETE FROM usage_events WHERE ${where}`).run(before);
  })();
}
