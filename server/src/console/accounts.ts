import type { DB } from "../db.js";
import { GRACE_DAYS, accountNow, addMonths, callsBetween, callsUsed, compedBetween, getAccount, hasFunnelEvent, usageWindow, type Account } from "../accounts.js";
import { resolveAccess, rulesFor, spentCents } from "../billing/entitlements.js";
import { forecast } from "../billing/lifecycle.js";
import { envFor } from "../billing/subscriptions.js";
import { PLANS, callsWithin, overageCents, type PlanId } from "../billing/plans.js";
import { resellerOf } from "../partners/partners.js";

const DAY = 86_400_000;

export type Reason = "token_reuse" | "past_due" | "trial_ending" | "limit_reached" | "near_limit" | "near_cap" | "canceling" | "declined";
export interface ListRow { id: string; name: string; email: string; plan: PlanId; status: Account["status"]; clock: boolean; reason: Reason | null; at: string | null; used: number | null; included: number }
export type Filter = "attention" | "trialing" | "active" | "past_due" | "canceled" | "free" | "all";
const PAGE = 60;

const toRow = (a: Account, reason: Reason | null = null, at: string | null = null, used: number | null = null): ListRow => ({
  id: a.id, name: a.business_name ?? a.email, email: a.email, plan: a.plan, status: a.status, clock: !!a.test_clock, reason, at, used, included: PLANS[a.plan].includedCalls,
});

/** Extra calls this period: what they cost, and the count at which the customer's limit stops them. */
function spend(db: DB, a: Account, now: Date) {
  const access = resolveAccess(a, rulesFor(db, a.id), now);
  if (access.billedPlan === "free" || resellerOf(db, a)) return null;
  const w = usageWindow(a, now), used = callsUsed(db, a, now), comped = compedBetween(db, a.id, w.start, w.end);
  const limitCents = a.spend_limit_cents ?? null;
  const billable = limitCents === null ? Infinity : callsWithin(access.billedPlan, limitCents);
  const stopsAt = Math.max(billable + comped, access.included);
  // Extra calls in credit are spent first, so they push the stop further away.
  return { spentCents: spentCents(access, used, comped), limitCents, billable, stopsAt, left: stopsAt - used + access.credits.reduce((n, c) => n + c.left, 0), end: w.end.toISOString() };
}

/** Accounts where doing something today changes the outcome, most urgent first. */
export function attention(db: DB, now = new Date()): ListRow[] {
  const out = new Map<string, ListRow>();
  const add = (a: Account, reason: Reason, at: string | null, used: number | null = null) => { if (!out.has(a.id)) out.set(a.id, toRow(a, reason, at, used)); };
  const all = (sql: string, ...p: unknown[]) => db.prepare(sql).all(...p) as (Account & { x: string; n: number })[];
  for (const a of all(`SELECT a.*, MAX(g.revoked_at) AS x FROM oauth_grants g JOIN accounts a ON a.id = g.account_id WHERE g.revoke_reason IN ('refresh_reused','code_reused') AND g.revoked_at > ? GROUP BY a.id ORDER BY x DESC`, new Date(now.getTime() - 7 * DAY).toISOString())) add(a, "token_reuse", a.x);
  for (const a of all("SELECT * FROM accounts WHERE status = 'past_due' ORDER BY grace_ends_at")) add(a, "past_due", a.grace_ends_at ?? null);
  for (const a of all("SELECT * FROM accounts WHERE spend_limit_cents IS NOT NULL AND status IN ('active','past_due') AND plan != 'free'")) {
    const s = spend(db, a, accountNow(a));
    if (!s) continue;
    if (s.left <= 0) add(a, "limit_reached", s.end);
    else if (s.limitCents! > 0 && s.spentCents >= s.limitCents! * 0.8) add(a, "near_limit", s.end);
  }
  for (const a of all("SELECT * FROM accounts WHERE status = 'trialing' AND trial_ends_at <= ? ORDER BY trial_ends_at LIMIT 20", new Date(now.getTime() + 3 * DAY).toISOString())) add(a, "trial_ending", a.trial_ends_at);
  for (const a of all("SELECT * FROM accounts WHERE status = 'active' AND card = 'declined'")) add(a, "declined", a.period_end ?? null);
  for (const a of all("SELECT * FROM accounts WHERE cancel_at_period_end = 1 ORDER BY period_end")) add(a, "canceling", a.period_end ?? null);
  const month = `${now.toISOString().slice(0, 7)}-01`;
  for (const a of all(
    `SELECT a.*, SUM(u.calls) AS n FROM (
       SELECT account_id, calls FROM usage_daily WHERE day >= ?1
       UNION ALL SELECT account_id, COUNT(*) FROM usage_events WHERE outcome = 'ok' AND rule_id IS NULL AND created_at >= ?1 GROUP BY account_id
     ) u JOIN accounts a ON a.id = u.account_id WHERE a.status IN ('free','canceled') GROUP BY a.id HAVING n >= ?2 ORDER BY n DESC LIMIT 20`, month, Math.floor(PLANS.free.includedCalls * 0.9),
  )) add(a, "near_cap", usageWindow(a, now).end.toISOString(), a.n);
  return [...out.values()];
}

export function listAccounts(db: DB, q: { filter: Filter; search: string; offset: number }) {
  const counts = Object.fromEntries((db.prepare("SELECT status, COUNT(*) AS n FROM accounts GROUP BY status").all() as { status: string; n: number }[]).map((r) => [r.status, r.n]));
  const urgent = attention(db);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const summary = { ...counts, all: total, attention: urgent.length };
  if (q.search) {
    // A search looks everywhere, whatever filter is on.
    const like = `%${q.search.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = db
      .prepare("SELECT * FROM accounts WHERE business_name LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\' OR id LIKE ?1 ESCAPE '\\' OR stripe_customer_id LIKE ?1 ESCAPE '\\' ORDER BY (status = 'free'), created_at DESC LIMIT ?2 OFFSET ?3")
      .all(like, PAGE + 1, q.offset) as Account[];
    return { counts: summary, more: rows.length > PAGE, rows: rows.slice(0, PAGE).map((a) => urgent.find((u) => u.id === a.id) ?? toRow(a)) };
  }
  if (q.filter === "attention") return { counts: summary, more: false, rows: urgent };
  const rows = (q.filter === "all"
    ? db.prepare("SELECT * FROM accounts ORDER BY synthetic, created_at DESC LIMIT ? OFFSET ?").all(PAGE + 1, q.offset)
    : db.prepare("SELECT * FROM accounts WHERE status = ? ORDER BY synthetic, created_at DESC LIMIT ? OFFSET ?").all(q.filter, PAGE + 1, q.offset)) as Account[];
  return { counts: summary, more: rows.length > PAGE, rows: rows.slice(0, PAGE).map((a) => toRow(a)) };
}

interface PastSegment { from: string; to: string; status: Account["status"]; plan: PlanId }

/** Rebuild the account's past from what it did: funnel events, then the state it is in now. */
export function history(db: DB, a: Account, now: Date): PastSegment[] {
  const ev = db.prepare("SELECT type, meta, created_at FROM funnel_events WHERE account_id = ? AND type IN ('trial_started','converted','churned') AND created_at <= ? ORDER BY created_at, id").all(a.id, now.toISOString()) as { type: string; meta: string | null; created_at: string }[];
  const out: PastSegment[] = [{ from: a.created_at, to: now.toISOString(), status: "free", plan: "free" }];
  const cut = (at: string, status: Account["status"], plan: PlanId) => {
    const last = out[out.length - 1];
    if (at <= last.from) { last.status = status; last.plan = plan; return; }
    last.to = at;
    out.push({ from: at, to: now.toISOString(), status, plan });
  };
  for (const e of ev) {
    const meta = e.meta ? (JSON.parse(e.meta) as { plan?: PlanId }) : {};
    if (e.type === "trial_started") {
      cut(e.created_at, "trialing", "pro");
      const end = a.status === "trialing" && a.trial_ends_at ? a.trial_ends_at : new Date(Date.parse(e.created_at) + 14 * DAY).toISOString();
      const next = ev.find((x) => x.type === "converted" && x.created_at >= e.created_at);
      if (end < now.toISOString() && !(next && next.created_at <= end)) cut(end, "free", "free");
    } else if (e.type === "converted") cut(e.created_at, "active", meta.plan ?? "pro");
    else cut(e.created_at, "canceled", "free");
  }
  const changed = db.prepare("SELECT created_at FROM billing_invoices WHERE account_id = ? AND kind = 'change' AND status != 'void' AND created_at <= ? ORDER BY id DESC LIMIT 1").get(a.id, now.toISOString()) as { created_at: string } | undefined;
  if (a.status === "past_due" && a.grace_ends_at) cut(new Date(Math.max(Date.parse(a.grace_ends_at) - GRACE_DAYS * DAY, Date.parse(a.period_start))).toISOString(), "past_due", a.plan);
  else if (changed && out[out.length - 1].plan !== a.plan) cut(changed.created_at, a.status, a.plan);
  const last = out[out.length - 1];
  last.status = a.status;
  last.plan = a.status === "trialing" ? "pro" : a.status === "active" || a.status === "past_due" ? a.plan : "free";
  return out;
}

export function accountDetail(db: DB, id: string) {
  const a = getAccount(db, id);
  if (!a) return undefined;
  const now = accountNow(a);
  const rules = rulesFor(db, id);
  const w = usageWindow(a, now);
  const used = callsUsed(db, a, now);
  const elapsed = Math.max(DAY, now.getTime() - w.start.getTime());
  const perMs = used / elapsed;
  const env = envFor(db, a);
  // Periods that haven't ended are estimated from this period's pace.
  const access = resolveAccess(a, rules, now);
  const comped = compedBetween(db, id, w.start, w.end);
  const cap = spend(db, a, now);
  const paced = {
    ...env,
    usage: (s: Date, e: Date) => {
      if (e <= now) return env.usage(s, e);
      const all = Math.round(perMs * (e.getTime() - s.getTime()));
      // A plan at no charge goes on paying for the calls between the two allowances.
      const free = access.basis === "comp" ? Math.max(0, Math.min(all, access.included) - access.billedIncluded) : 0;
      return Math.min(cap?.billable ?? Infinity, Math.max(0, all - Math.max(free, s.getTime() === w.start.getTime() ? comped : 0)));
    },
  };
  const until = new Date(now.getTime() + 62 * DAY);
  const { steps, segments } = forecast(a, rules, now, until, paced);

  const paid = a.status === "active" || a.status === "past_due";
  const periods: { start: string; end: string; used: number; included: number }[] = [];
  for (let i = 3; i >= 1; i--) {
    const start = addMonths(w.start, -i, a.anchor_day ?? w.start.getUTCDate()), end = addMonths(w.start, -i + 1, a.anchor_day ?? w.start.getUTCDate());
    if (end <= new Date(a.created_at)) continue;
    const plan = history(db, a, now).filter((s) => s.from < end.toISOString()).at(-1)?.plan ?? "free";
    periods.push({ start: start.toISOString(), end: end.toISOString(), used: callsBetween(db, id, start, end), included: PLANS[plan].includedCalls });
  }
  const projected = Math.min(cap ? Math.max(used, cap.stopsAt) : Infinity, Math.round(perMs * (w.end.getTime() - w.start.getTime())));
  // The moment this pace meets the limit, if that is before the period ends.
  const left = cap?.left ?? Infinity;
  const reaches = left <= 0 ? now.getTime() : perMs > 0 ? now.getTime() + left / perMs : Infinity;
  const { clock_snapshot, stripe_event_at, invoice_seq, synthetic, ...pub } = a as Account & { invoice_seq: number };
  void clock_snapshot; void stripe_event_at; void invoice_seq; void synthetic;
  const partner = a.partner_id ? (db.prepare("SELECT name, model, white_label_name FROM partners WHERE id = ?").get(a.partner_id) as { name: string; model: string; white_label_name: string | null }) : null;

  return {
    account: { ...pub, now: now.toISOString() },
    partner, access, rules, rate: env.rate,
    usage: { start: w.start.toISOString(), end: w.end.toISOString(), used, projected, paid },
    spend: cap && {
      spentCents: cap.spentCents, limitCents: cap.limitCents, reached: left <= 0,
      reachedAt: reaches < w.end.getTime() ? new Date(reaches).toISOString() : null,
      projectedCents: Math.max(cap.spentCents, overageCents(access.billedPlan, paced.usage(w.start, w.end))),
    },
    periods,
    trialUsed: hasFunnelEvent(db, id, "trial_started"),
    past: history(db, a, now),
    forecast: segments,
    steps: steps.map(({ account: next, ...s }) => ({ ...s, plan: next.plan, status: next.status })),
    invoices: (db.prepare("SELECT id, kind, status, lines, total_cents, created_at FROM billing_invoices WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 24").all(id) as { lines: string }[]).map((i) => ({ ...i, lines: JSON.parse(i.lines) })),
    grants: db.prepare(
      `SELECT g.id, g.scope, g.created_at, g.last_used_at, g.revoked_at, g.revoke_reason, COALESCE(c.client_name, g.client_id) AS client, c.registration,
         (SELECT COUNT(*) FROM tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh') AS rotations,
         (SELECT MAX(expires_at) FROM tokens t WHERE t.grant_id = g.id AND t.revoked = 0) AS expires_at
       FROM oauth_grants g LEFT JOIN oauth_clients c ON c.client_id = g.client_id WHERE g.account_id = ? ORDER BY g.revoked_at IS NOT NULL, COALESCE(g.last_used_at, g.created_at) DESC LIMIT 20`,
    ).all(id),
    activity: activity(db, a),
  };
}

const FUNNEL: Record<string, string> = { installed: "Connected", first_call: "First tool call", activated: "Activated", upgrade_prompt: "Saw an upgrade offer", trial_started: "Trial started", checkout_started: "Opened checkout", converted: "Subscribed", churned: "Left" };

const HOOK: Record<string, string> = { stale: "out of date", unmatched: "no account", rejected: "bad signature" };

function activity(db: DB, a: Account) {
  const audit = db.prepare("SELECT id, at, actor, action, detail, before IS NOT NULL AS undoable, version_after, undone_at FROM audit_log WHERE account_id = ? ORDER BY id DESC LIMIT 40").all(a.id) as { id: number; at: string; actor: string; action: string; detail: string; undoable: number; version_after: number; undone_at: string | null }[];
  const funnel = db.prepare("SELECT type, meta, created_at AS at FROM funnel_events WHERE account_id = ? ORDER BY id DESC LIMIT 20").all(a.id) as { type: string; meta: string | null; at: string }[];
  const hooks = db.prepare("SELECT id, type, outcome, detail, received_at AS at FROM webhook_deliveries WHERE account_id = ? ORDER BY id DESC LIMIT 20").all(a.id) as { id: number; type: string; outcome: string; detail: string | null; at: string }[];
  return [
    ...audit.map((e) => ({ at: e.at, by: e.actor, text: e.detail, undone: !!e.undone_at, undo: e.undoable && !e.undone_at && e.version_after === a.version ? e.id : null, delivery: null as number | null })),
    ...funnel.map((e) => ({ at: e.at, by: "customer", text: FUNNEL[e.type] ?? e.type, undone: false, undo: null, delivery: null })),
    ...hooks.map((e) => ({ at: e.at, by: "stripe", text: `${e.type}, ${HOOK[e.outcome] ?? e.outcome}`, undone: false, undo: null, delivery: e.id })),
  ].sort((x, y) => y.at.localeCompare(x.at)).slice(0, 60);
}
