import { nowIso, type DB } from "../db.js";
import { getAccount, type Account } from "../accounts.js";
import { sendBatch, type MeterBatch } from "./metering.js";
import { overageCents } from "./lifecycle.js";
import { exGst } from "./plans.js";
import type { BillingProvider } from "./stripe.js";
import { addBalance } from "./subscriptions.js";

/**
 * Compare our usage ledger with what the processor has on its meter, for one
 * month, and say why they differ.
 *
 *  waiting   not sent yet, or held because a retry might no longer be de-duplicated
 *  missing   we were told it arrived, the meter has no trace of it
 *  extra     on the meter, not in our ledger
 *  amount    same event, different number of calls
 */
export type Cause = "waiting" | "missing" | "extra" | "amount" | "unexplained";
export interface Finding {
  key: string; cause: Cause; accountId: string; batchId: string | null; day: string;
  ours: number; theirs: number;
  /** Net revenue at stake if nobody acts. Negative means the customer pays too much. */
  impactCents: number;
  /** What pressing "fix" does. */
  fix: "send" | "cancel" | "credit" | null;
  note: string | null;
}
export interface Reconciliation {
  month: string; ours: number; theirs: number; accounts: number; matched: number;
  findings: (Finding & { email: string; business: string | null; plan: string })[];
  waitingCustomer: number; settledWithPartner: number;
}

const CANCEL_WINDOW_MS = 24 * 3_600_000; // Stripe cancels a meter event only within a day of receiving it
const bounds = (month: string) => {
  const start = new Date(`${month}-01T00:00:00Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return { start, end };
};

interface MeterEvent { identifier: string; account_id: string; calls: number; used_at: string; received_at: string }

export async function reconcile(db: DB, billing: BillingProvider, month: string, now = new Date()): Promise<Reconciliation> {
  const { start, end } = bounds(month);
  const batches = db.prepare("SELECT * FROM meter_batches WHERE day >= ? AND day < ?").all(start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)) as MeterBatch[];
  const ledger = batches.filter((b) => b.state !== "partner" && b.state !== "no_customer");
  const ours = new Map<string, number>();
  for (const b of ledger) ours.set(b.account_id, (ours.get(b.account_id) ?? 0) + b.calls);
  const theirs = new Map<string, number>();
  const raw: Omit<Finding, "impactCents">[] = [];
  const base = (b: MeterBatch) => ({ key: b.id, accountId: b.account_id, batchId: b.id, day: b.day, ours: b.calls });

  if (billing.mode === "demo") {
    const events = db.prepare("SELECT * FROM demo_meter_events WHERE cancelled_at IS NULL AND used_at >= ? AND used_at < ?").all(start.toISOString(), end.toISOString()) as MeterEvent[];
    const byId = new Map(events.map((e) => [e.identifier, e]));
    for (const e of events) theirs.set(e.account_id, (theirs.get(e.account_id) ?? 0) + e.calls);
    const known = new Set(ledger.map((b) => b.id));
    for (const b of ledger) {
      const e = byId.get(b.id);
      if (!e) raw.push({ ...base(b), cause: b.state === "sent" ? "missing" : "waiting", theirs: 0, fix: "send", note: b.last_error });
      else if (e.calls !== b.calls) raw.push({ ...base(b), cause: "amount", theirs: e.calls, fix: null, note: null });
      else if (b.state !== "sent") raw.push({ ...base(b), cause: "waiting", theirs: e.calls, fix: "send", note: "Already on the meter" });
    }
    for (const e of events) {
      if (known.has(e.identifier)) continue;
      const recent = now.getTime() - Date.parse(e.received_at) < CANCEL_WINDOW_MS;
      raw.push({ key: e.identifier, cause: "extra", accountId: e.account_id, batchId: null, day: e.used_at.slice(0, 10), ours: 0, theirs: e.calls, fix: recent ? "cancel" : "credit", note: null });
    }
  } else {
    // Stripe exposes totals per customer, not single events: explain what we can from our side.
    for (const [id, n] of ours) {
      const acct = getAccount(db, id)!;
      const total = await billing.meterTotal(acct, start, end);
      theirs.set(id, total);
      const open = ledger.filter((b) => b.account_id === id && b.state !== "sent");
      for (const b of open) raw.push({ ...base(b), cause: "waiting", theirs: 0, fix: b.state === "pending" ? "send" : null, note: b.last_error });
      const rest = n - open.reduce((t, b) => t + b.calls, 0) - total;
      if (rest !== 0) raw.push({ key: `diff_${id}`, cause: "unexplained", accountId: id, batchId: null, day: month, ours: n, theirs: total, fix: null, note: null });
    }
  }

  // Money moves only above the plan's allowance, so price the findings of an account one
  // after another: from what the meter says to what it should say. They add up to the total.
  const accounts = new Map<string, Account>();
  const at = new Map(theirs);
  const priced = raw
    .sort((x, y) => x.day.localeCompare(y.day) || x.key.localeCompare(y.key))
    .map((f): Finding => {
      const a = accounts.get(f.accountId) ?? getAccount(db, f.accountId)!;
      accounts.set(a.id, a);
      const from = at.get(a.id) ?? 0, to = from + f.ours - f.theirs;
      at.set(a.id, to);
      return { ...f, impactCents: exGst(overageCents(a.plan, to)) - exGst(overageCents(a.plan, from)) };
    });
  const ids = new Set([...ours.keys(), ...theirs.keys()]);
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  return {
    month, ours: sum(ours), theirs: sum(theirs), accounts: ids.size,
    matched: [...ids].filter((id) => !accounts.has(id)).length,
    findings: priced
      .map((f) => {
        const a = accounts.get(f.accountId)!;
        return { ...f, email: a.email, business: a.business_name, plan: a.plan };
      })
      .sort((x, y) => Math.abs(y.impactCents) - Math.abs(x.impactCents) || y.day.localeCompare(x.day)),
    waitingCustomer: batches.filter((b) => b.state === "no_customer").reduce((n, b) => n + b.calls, 0),
    settledWithPartner: batches.filter((b) => b.state === "partner").reduce((n, b) => n + b.calls, 0),
  };
}

/**
 * Fix findings one by one. Each is looked up again right before acting, so a
 * finding that has resolved itself meanwhile is skipped, never fixed twice.
 */
export async function fixFindings(db: DB, billing: BillingProvider, month: string, keys: string[], now = new Date()): Promise<{ fixed: string[]; skipped: string[] }> {
  const fixed: string[] = [], skipped: string[] = [];
  const fresh = new Map((await reconcile(db, billing, month, now)).findings.map((f) => [f.key, f]));
  for (const key of new Set(keys)) {
    const f = fresh.get(key);
    let ok = false;
    if (f?.fix === "send" && f.batchId) {
      const b = db.prepare("SELECT * FROM meter_batches WHERE id = ?").get(f.batchId) as MeterBatch;
      // We just saw whether it is on the meter, so the de-duplication window no longer matters.
      ok = await sendBatch(db, billing, { ...b, first_attempt_at: null }, now);
    } else if (f?.fix === "cancel" && billing.mode === "demo") {
      ok = Number(db.prepare("UPDATE demo_meter_events SET cancelled_at = ? WHERE identifier = ? AND cancelled_at IS NULL").run(nowIso(), key).changes) > 0;
    } else if (f?.fix === "credit" && billing.mode === "demo") {
      ok = db.transaction(() => {
        const a = getAccount(db, f.accountId)!;
        // Too late to cancel at the processor: accept its record and give the money back.
        db.prepare("INSERT INTO meter_batches (id, account_id, day, usage_at, calls, state, next_attempt_at, created_at, sent_at, last_error) VALUES (?, ?, ?, ?, ?, 'sent', ?, ?, ?, 'credited')").run(key, a.id, f.day, `${f.day}T12:00:00.000Z`, f.theirs, nowIso(), nowIso(), nowIso());
        const cents = Math.max(0, -Math.round((f.impactCents * 11) / 10));
        if (cents) addBalance(db, a.id, cents, `Credit for ${f.theirs} calls metered in error on ${f.day}`);
        return true;
      })();
    }
    (ok ? fixed : skipped).push(key);
  }
  return { fixed, skipped };
}
