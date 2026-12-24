import { randomUUID } from "node:crypto";
import { nowIso, type DB } from "../db.js";
import { accountNow, addMonths, callsBetween, compedBetween, getAccount, monthKey, trackFunnel, usageWindow, type Account } from "../accounts.js";
import { rulesFor, type Rule } from "./entitlements.js";
import { previewChange, step, type Env, type InvoiceDraft, type Step } from "./lifecycle.js";
import { PLANS, exGst, type PlanId } from "./plans.js";
import { recordRevenue } from "./revenue.js";
import { fmtAud } from "../domain/gst.js";
import { resellerOf } from "../partners/partners.js";

const shortDate = (d: Date) => d.toLocaleDateString("en-AU", { day: "numeric", month: "short", timeZone: "UTC" });

/** Refused by a rule, with a message that is safe to show. */
export class Refused extends Error {
  constructor(message: string, public status = 409) { super(message); }
}

export function envFor(db: DB, a: Account): Env {
  const p = a.partner_id ? (db.prepare("SELECT model, wholesale_discount FROM partners WHERE id = ?").get(a.partner_id) as { model: string; wholesale_discount: number } | undefined) : undefined;
  return { rate: p?.model === "reseller" ? 1 - p.wholesale_discount : 1, usage: (start, end) => callsBetween(db, a.id, start, end) - compedBetween(db, a.id, start, end) };
}

const STATE = [
  "plan", "status", "trial_ends_at", "period_start", "period_end", "grace_ends_at", "anchor_day", "cancel_at_period_end", "pending_plan", "card",
  "dunning_attempt", "balance_cents", "stripe_subscription_id", "ended_subscription_id", "spend_limit_cents", "test_clock", "clock_snapshot",
] as const;

function writeState(db: DB, id: string, a: Account) {
  db.prepare(`UPDATE accounts SET ${STATE.map((c) => `${c} = ?`).join(", ")}, version = version + 1 WHERE id = ?`).run(...STATE.map((c) => a[c] ?? (["cancel_at_period_end", "dunning_attempt", "balance_cents"].includes(c) ? 0 : c === "card" ? "ok" : null)), id);
}

function writeInvoice(db: DB, accountId: string, d: InvoiceDraft, at: string): number {
  return Number(
    db.prepare("INSERT INTO billing_invoices (account_id, kind, status, lines, total_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(accountId, d.kind, d.status, JSON.stringify(d.lines), d.totalCents, at).lastInsertRowid,
  );
}

/** Keep this month's recurring revenue in line with the plan. Test clocks never touch the books. */
function bookMonth(db: DB, a: Account) {
  if (a.test_clock) return;
  if (a.status === "active" && a.plan !== "free") recordRevenue(db, a, PLANS[a.plan].monthlyCents, exGst(PLANS[a.plan].monthlyCents));
}

function applyStep(db: DB, s: Step) {
  const id = s.account.id;
  writeState(db, id, s.account);
  if (s.invoice) writeInvoice(db, id, s.invoice, s.at);
  if (s.settlesOpen) db.prepare("UPDATE billing_invoices SET status = 'paid' WHERE account_id = ? AND status = 'open'").run(id);
  if (s.type === "access_ended") db.prepare("UPDATE billing_invoices SET status = 'void' WHERE account_id = ? AND status = 'open'").run(id);
  if (!s.account.test_clock) {
    if (["renewed", "plan_changed", "recovered"].includes(s.type)) bookMonth(db, s.account);
    if (s.type === "canceled" || s.type === "access_ended") trackFunnel(db, id, "churned", { reason: s.type }, s.at);
  }
}

interface Snapshot { account: Account; rules: Rule[]; invoice: number; usage: number; funnel: number; open: number[] }
const maxId = (db: DB, table: string, id: string) => (db.prepare(`SELECT COALESCE(MAX(id), 0) AS n FROM ${table} WHERE account_id = ?`).get(id) as { n: number }).n;
const snapshot = (db: DB, a: Account): Snapshot => ({
  account: { ...a, clock_snapshot: null }, rules: rulesFor(db, a.id), invoice: maxId(db, "billing_invoices", a.id), usage: maxId(db, "usage_events", a.id), funnel: maxId(db, "funnel_events", a.id),
  open: (db.prepare("SELECT id FROM billing_invoices WHERE account_id = ? AND status = 'open'").all(a.id) as { id: number }[]).map((r) => r.id),
});
/** Invoices that were waiting for payment wait again. */
const reopen = (db: DB, s: Snapshot) => { for (const n of s.open) db.prepare("UPDATE billing_invoices SET status = 'open' WHERE id = ?").run(n); };

function restoreRules(db: DB, id: string, before: Rule[], onNew: "revoke" | "delete", at: string) {
  for (const r of before) db.prepare("UPDATE entitlement_rules SET revoked_at = ?, ends_at = ? WHERE id = ?").run(r.revoked_at, r.ends_at, r.id);
  const keep = JSON.stringify(before.map((r) => r.id));
  db.prepare(
    onNew === "delete"
      ? "DELETE FROM entitlement_rules WHERE account_id = ? AND id NOT IN (SELECT value FROM json_each(?))"
      : "UPDATE entitlement_rules SET revoked_at = COALESCE(revoked_at, ?3) WHERE account_id = ?1 AND id NOT IN (SELECT value FROM json_each(?2))",
  ).run(...(onNew === "delete" ? [id, keep] : [id, keep, at]));
}

/**
 * Every console change goes through here: check that the account is still the
 * version the operator was looking at, apply, and write an audit entry that
 * holds enough to undo it.
 */
export function mutate(db: DB, id: string, m: { version?: number; actor?: string; action: string; undoable?: boolean }, fn: (a: Account, now: Date) => string): { auditId: number } {
  return db.transaction(() => {
    const a = getAccount(db, id);
    if (!a) throw new Refused("Account not found", 404);
    if (m.version !== undefined && m.version !== a.version) throw new Refused("This account changed since you opened it. Check it and try again.");
    const before = snapshot(db, a);
    const detail = fn(a, accountNow(a));
    // A change that only touched rules still counts as a new version.
    if (getAccount(db, id)!.version === a.version) db.prepare("UPDATE accounts SET version = version + 1 WHERE id = ?").run(id);
    const { version } = getAccount(db, id)!;
    const r = db
      .prepare("INSERT INTO audit_log (at, actor, account_id, action, detail, before, version_after) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(nowIso(), m.actor ?? "console", id, m.action, detail, m.undoable === false ? null : JSON.stringify(before), version);
    return { auditId: Number(r.lastInsertRowid) };
  })();
}

/** Put the account back as it was before one change. Only the latest change can be undone. */
export function undo(db: DB, accountId: string, auditId: number) {
  db.transaction(() => {
    const e = db.prepare("SELECT * FROM audit_log WHERE id = ? AND account_id = ?").get(auditId, accountId) as
      | { before: string | null; version_after: number; undone_at: string | null; action: string; detail: string }
      | undefined;
    if (!e) throw new Refused("Change not found", 404);
    if (!e.before || e.undone_at) throw new Refused("This change can't be undone.");
    const a = getAccount(db, accountId)!;
    if (a.version !== e.version_after) throw new Refused("The account has changed again since. Undo is no longer safe.");
    const b = JSON.parse(e.before) as Snapshot;
    writeState(db, accountId, { ...b.account, clock_snapshot: a.clock_snapshot && b.account.test_clock ? a.clock_snapshot : null });
    restoreRules(db, accountId, b.rules, "revoke", nowIso());
    db.prepare("UPDATE billing_invoices SET status = 'void' WHERE account_id = ? AND id > ?").run(accountId, b.invoice);
    reopen(db, b);
    const back = getAccount(db, accountId)!;
    if (!back.test_clock && (back.status !== "active" || back.plan === "free") && a.status === "active") {
      const month = monthKey();
      db.prepare("UPDATE revenue_months SET mrr_cents = 0, plan = 'free' WHERE account_id = ? AND month = ?").run(accountId, month);
      db.prepare("DELETE FROM partner_ledger WHERE account_id = ? AND period = ?").run(accountId, month);
      db.prepare("DELETE FROM funnel_events WHERE account_id = ? AND type = 'converted' AND id > ?").run(accountId, b.funnel);
    }
    bookMonth(db, back);
    db.prepare("UPDATE audit_log SET undone_at = ? WHERE id = ?").run(nowIso(), auditId);
  })();
}

export interface RuleInput { kind: Rule["kind"]; feature?: string | null; plan?: string | null; amount?: number | null; reason: string; days?: number | null }

export function addRule(db: DB, id: string, version: number | undefined, input: RuleInput) {
  const ruleId = `rul_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const r = mutate(db, id, { version, action: input.kind === "block" ? "block" : "grant" }, (_a, now) => {
    const ends = input.days ? new Date(now.getTime() + input.days * 86_400_000).toISOString() : null;
    db.prepare(
      "INSERT INTO entitlement_rules (id, account_id, kind, feature, plan, amount, reason, starts_at, ends_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(ruleId, id, input.kind, input.feature ?? null, input.plan ?? null, input.amount ?? null, input.reason, now.toISOString(), ends, now.toISOString());
    const what = input.kind === "calls" ? `${input.amount!.toLocaleString("en-AU")} extra calls` : input.kind === "plan" ? `${PLANS[input.plan as PlanId].name} at no charge` : `${input.kind === "block" ? "Blocked" : "Allowed"} ${input.feature}`;
    return ends ? `${what} until ${ends.slice(0, 10)}` : what;
  });
  return { ...r, ruleId };
}

export function endRule(db: DB, id: string, version: number | undefined, ruleId: string) {
  return mutate(db, id, { version, action: "rule_ended" }, (_a, now) => {
    const r = db.prepare("UPDATE entitlement_rules SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL RETURNING reason").get(now.toISOString(), ruleId, id) as { reason: string } | undefined;
    if (!r) throw new Refused("That rule has already ended.");
    return `Ended: ${r.reason}`;
  });
}

export function changePlan(db: DB, id: string, version: number | undefined, plan: PlanId) {
  return mutate(db, id, { version, action: "plan" }, (a, now) => {
    if (a.status === "past_due") throw new Refused("A payment is overdue. Collect it before changing the plan.");
    if (plan === "free") throw new Refused("Cancel the subscription to move to Free.");
    if (a.status === "active" && a.plan === plan) {
      if (!a.pending_plan && !a.cancel_at_period_end) throw new Refused(`Already on ${PLANS[plan].name}.`);
      writeState(db, id, { ...a, pending_plan: null, cancel_at_period_end: 0 });
      return `Keeps ${PLANS[plan].name}`;
    }
    const env = envFor(db, a);
    const p = previewChange(a, plan, now, env.rate);
    if (p.when === "period_end") {
      writeState(db, id, { ...a, pending_plan: plan, cancel_at_period_end: 0 });
      return `${PLANS[a.plan].name} to ${PLANS[plan].name} on ${shortDate(new Date(p.effectiveAt))}`;
    }
    if (a.card === "declined") throw new Refused("The card on file is declined.");
    const starting = !(a.status === "active" && a.plan !== "free");
    const used = -(p.lines.find((l) => l.label === "Account credit")?.cents ?? 0);
    const next: Account = {
      ...a, plan, status: "active", pending_plan: null, cancel_at_period_end: 0, grace_ends_at: null, dunning_attempt: 0, balance_cents: (a.balance_cents ?? 0) - used,
      ...(starting ? { period_start: now.toISOString(), period_end: addMonths(now, 1).toISOString(), anchor_day: now.getUTCDate(), stripe_subscription_id: `sub_demo_${randomUUID().slice(0, 12)}`, stripe_customer_id: a.stripe_customer_id ?? `cus_demo_${id.slice(5)}` } : {}),
    };
    writeState(db, id, next);
    writeInvoice(db, id, { kind: starting ? "start" : "change", status: "paid", lines: p.lines, totalCents: p.dueNowCents }, now.toISOString());
    if (!a.test_clock) trackFunnel(db, id, "converted", { plan, via: "console" }, now.toISOString());
    bookMonth(db, getAccount(db, id)!);
    return starting ? `Started ${PLANS[plan].name}` : `${PLANS[a.plan].name} to ${PLANS[plan].name}`;
  });
}

export function setCancel(db: DB, id: string, version: number | undefined, cancel: boolean) {
  return mutate(db, id, { version, action: "cancel" }, (a) => {
    if (a.status !== "active" || a.plan === "free") throw new Refused("There is no running subscription.");
    if (!!a.cancel_at_period_end === cancel) throw new Refused(cancel ? "Already set to cancel." : "Not set to cancel.");
    writeState(db, id, { ...a, cancel_at_period_end: cancel ? 1 : 0, pending_plan: null });
    return cancel ? `Cancels on ${usageWindow(a).end.toISOString().slice(0, 10)}` : "Cancellation withdrawn";
  });
}

export function setCard(db: DB, id: string, version: number | undefined, card: "ok" | "declined") {
  return mutate(db, id, { version, action: "card" }, (a) => {
    const pays = card === "ok" && a.status === "past_due";
    writeState(db, id, { ...a, card, ...(pays ? { status: "active", grace_ends_at: null, dunning_attempt: 0 } : {}) });
    if (pays) {
      db.prepare("UPDATE billing_invoices SET status = 'paid' WHERE account_id = ? AND status = 'open'").run(id);
      bookMonth(db, { ...a, status: "active" });
    }
    return pays ? "New card, overdue invoice paid" : card === "ok" ? "Card accepted" : "Card declines the next charge";
  });
}

/** Cap what extra calls may cost in a period. Null removes the cap. */
export function setSpendLimit(db: DB, id: string, version: number | undefined, cents: number | null, actor?: "assistant" | "customer") {
  return mutate(db, id, { version, action: "limit", actor }, (a) => {
    const seller = resellerOf(db, a);
    if (seller) throw new Refused(`${seller} pays for this account's calls, so there is no limit to set.`);
    const was = a.spend_limit_cents ?? null;
    if (was === cents) throw new Refused(cents === null ? "There is no limit." : `The limit is already ${fmtAud(cents)}.`);
    writeState(db, id, { ...a, spend_limit_cents: cents });
    return cents === null ? `Spend limit of ${fmtAud(was!)} removed` : was === null ? `Spend limit set to ${fmtAud(cents)}` : `Spend limit ${fmtAud(was)} to ${fmtAud(cents)}`;
  });
}

/** More time on a trial or on a payment grace period. */
export function extend(db: DB, id: string, version: number | undefined, days: number) {
  return mutate(db, id, { version, action: "extend" }, (a, now) => {
    const field = a.status === "trialing" ? "trial_ends_at" : a.status === "past_due" ? "grace_ends_at" : null;
    if (!field || !a[field]) throw new Refused("Only a trial or a grace period can be extended.");
    const to = new Date(Math.max(Date.parse(a[field]!), now.getTime()) + days * 86_400_000).toISOString();
    writeState(db, id, { ...a, [field]: to });
    return `${field === "trial_ends_at" ? "Trial" : "Grace"} runs to ${to.slice(0, 10)}`;
  });
}

/** Move an account's own time forward and let everything due on the way happen. */
export function advanceClock(db: DB, id: string, version: number | undefined, to: Date): Step[] {
  const steps: Step[] = [];
  mutate(db, id, { version, action: "clock", undoable: false }, (a, now) => {
    if (to <= now) throw new Refused("The clock only moves forward. Reset it to go back.");
    if (to.getTime() - now.getTime() > 400 * 86_400_000) throw new Refused("Move at most 400 days at a time.");
    let cur: Account = a.test_clock ? a : { ...a, test_clock: now.toISOString(), clock_snapshot: JSON.stringify(snapshot(db, a)) };
    const env = envFor(db, a);
    for (let s = step(cur, to, env); s; s = step(cur, to, env)) {
      cur = { ...s.account, test_clock: s.at };
      applyStep(db, { ...s, account: cur });
      steps.push(s);
      if (steps.length > 400) throw new Refused("Too many steps for one move.");
    }
    writeState(db, id, { ...cur, test_clock: to.toISOString() });
    return `Clock moved to ${shortDate(to)}`;
  });
  return steps;
}

/** Back to real time, with everything that happened under the clock removed. */
export function resetClock(db: DB, id: string, version: number | undefined) {
  mutate(db, id, { version, action: "clock", undoable: false }, (a) => {
    if (!a.test_clock || !a.clock_snapshot) throw new Refused("No test clock is running.");
    const s = JSON.parse(a.clock_snapshot) as Snapshot;
    for (const [table, max] of [["billing_invoices", s.invoice], ["usage_events", s.usage], ["funnel_events", s.funnel]] as const) db.prepare(`DELETE FROM ${table} WHERE account_id = ? AND id > ?`).run(id, max);
    reopen(db, s);
    writeState(db, id, { ...s.account, test_clock: null, clock_snapshot: null });
    restoreRules(db, id, s.rules, "delete", nowIso());
    return "Clock reset";
  });
}

/**
 * Let real time do its work: end trials everywhere, and in demo mode also
 * renew, retry and cancel (with a Stripe key, Stripe does that and tells us).
 */
export function advanceDue(db: DB, demo: boolean, now = new Date(), limit = 500): number {
  const at = now.toISOString();
  const rows = db
    .prepare(
      `SELECT id FROM accounts WHERE test_clock IS NULL AND (
         (status = 'trialing' AND trial_ends_at <= ?1)
         ${demo ? "OR (status = 'active' AND plan != 'free' AND period_end <= ?1) OR (status = 'past_due' AND grace_ends_at IS NOT NULL)" : ""}) LIMIT ?2`,
    )
    .all(at, limit) as { id: string }[];
  let n = 0;
  for (const { id } of rows) {
    db.transaction(() => {
      let cur = getAccount(db, id)!;
      const env = envFor(db, cur);
      for (let s = step(cur, now, env); s; s = step(cur, now, env)) {
        applyStep(db, s);
        cur = getAccount(db, id)!;
        db.prepare("INSERT INTO audit_log (at, actor, account_id, action, detail, version_after) VALUES (?, 'system', ?, ?, ?, ?)").run(s.at, id, s.type, s.detail, cur.version);
        n++;
      }
    })();
  }
  return n;
}

/** Money we owe back, taken off the next invoice. No undo: the meter ledger already counts it as given. */
export function addBalance(db: DB, id: string, cents: number, why: string) {
  return mutate(db, id, { action: "credit", undoable: false }, (a) => {
    writeState(db, id, { ...a, balance_cents: (a.balance_cents ?? 0) + cents });
    return why;
  });
}

