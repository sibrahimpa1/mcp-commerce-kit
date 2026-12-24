import { GRACE_DAYS, addMonths, usageWindow, type Account } from "../accounts.js";
import { resolveAccess, type Access, type Rule } from "./entitlements.js";
import { PLANS, type PlanId } from "./plans.js";

/**
 * Subscription lifecycle as a pure state machine. Given an account and a time,
 * `step` returns the next thing that happens to it: trial end, renewal, failed
 * payment, retry, end of grace, cancellation. The same function runs the real
 * demo billing, the test clock and the forecast on the account page, so what
 * the forecast shows is what will happen.
 */
export const RETRY_DAYS = [1, 3, 5];
const DAY = 86_400_000;

export interface InvoiceLine { label: string; cents: number }
export interface InvoiceDraft { kind: "start" | "renewal" | "change"; status: "paid" | "open"; lines: InvoiceLine[]; totalCents: number }
export type StepType = "trial_ended" | "renewed" | "plan_changed" | "payment_failed" | "retry_failed" | "recovered" | "access_ended" | "canceled";
export interface Step { at: string; type: StepType; detail: string; account: Account; invoice?: InvoiceDraft; settlesOpen?: boolean }

export interface Env {
  /** Billable calls in a period, for the overage line. */
  usage: (start: Date, end: Date) => number;
  /** Price multiplier: a reseller's clients are billed at wholesale. */
  rate: number;
}

export const planPrice = (plan: PlanId, rate: number) => Math.round(PLANS[plan].monthlyCents * rate);
export const overageCents = (plan: PlanId, calls: number) => Math.round(Math.max(0, calls - PLANS[plan].includedCalls) * PLANS[plan].overageCentsPerCall);

export function invoice(kind: InvoiceDraft["kind"], status: InvoiceDraft["status"], lines: InvoiceLine[], balance: number): { draft: InvoiceDraft; balance: number } {
  const sum = lines.reduce((n, l) => n + l.cents, 0);
  const credit = Math.min(balance, Math.max(0, sum));
  const all = credit > 0 ? [...lines, { label: "Account credit", cents: -credit }] : lines;
  return { draft: { kind, status, lines: all, totalCents: sum - credit }, balance: balance - credit };
}

function due(a: Account): { at: Date; what: "trial" | "period" | "retry" | "grace" } | null {
  if (a.status === "trialing" && a.trial_ends_at) return { at: new Date(a.trial_ends_at), what: "trial" };
  if (a.status === "active" && a.plan !== "free" && a.period_end) return { at: new Date(a.period_end), what: "period" };
  if (a.status === "past_due" && a.grace_ends_at) {
    const failedAt = Date.parse(a.grace_ends_at) - GRACE_DAYS * DAY;
    const retry = RETRY_DAYS[(a.dunning_attempt ?? 1) - 1];
    return retry !== undefined ? { at: new Date(failedAt + retry * DAY), what: "retry" } : { at: new Date(a.grace_ends_at), what: "grace" };
  }
  return null;
}

const free = (a: Account, status: "free" | "canceled"): Account => ({
  ...a, status, plan: "free", period_end: null, grace_ends_at: null, trial_ends_at: status === "free" ? a.trial_ends_at : null,
  cancel_at_period_end: 0, pending_plan: null, dunning_attempt: 0,
  ended_subscription_id: a.stripe_subscription_id ?? a.ended_subscription_id, stripe_subscription_id: null,
});

/** The next transition at or before `until`, or null when nothing is due. */
export function step(a: Account, until: Date, env: Env): Step | null {
  const d = due(a);
  if (!d || d.at > until) return null;
  const at = d.at.toISOString();
  const name = PLANS[a.plan].name;
  switch (d.what) {
    case "trial":
      return { at, type: "trial_ended", detail: "Trial ended", account: free(a, "free") };
    case "period": {
      if (a.cancel_at_period_end) return { at, type: "canceled", detail: `${name} cancelled`, account: free(a, "canceled") };
      const plan = a.pending_plan ?? a.plan;
      const start = d.at;
      const end = addMonths(start, 1, a.anchor_day ?? start.getUTCDate());
      const over = overageCents(a.plan, env.usage(new Date(a.period_start), start));
      const lines: InvoiceLine[] = [{ label: `${PLANS[plan].name}, monthly`, cents: planPrice(plan, env.rate) }];
      if (over) lines.push({ label: `${name} calls above allowance`, cents: Math.round(over * env.rate) });
      const paid = a.card !== "declined";
      const inv = invoice("renewal", paid ? "paid" : "open", lines, a.balance_cents ?? 0);
      const next: Account = { ...a, plan, pending_plan: null, period_start: start.toISOString(), period_end: end.toISOString(), balance_cents: inv.balance };
      if (paid || inv.draft.totalCents === 0) {
        inv.draft.status = "paid";
        return { at, type: plan === a.plan ? "renewed" : "plan_changed", detail: plan === a.plan ? `${name} renewed` : `${name} to ${PLANS[plan].name}`, account: next, invoice: inv.draft };
      }
      return {
        at, type: "payment_failed", detail: "Card declined", invoice: inv.draft,
        account: { ...next, status: "past_due", dunning_attempt: 1, grace_ends_at: new Date(d.at.getTime() + GRACE_DAYS * DAY).toISOString() },
      };
    }
    case "retry":
      if (a.card !== "declined") return { at, type: "recovered", detail: "Retry paid", settlesOpen: true, account: { ...a, status: "active", grace_ends_at: null, dunning_attempt: 0 } };
      return { at, type: "retry_failed", detail: `Retry ${a.dunning_attempt ?? 1} declined`, account: { ...a, dunning_attempt: (a.dunning_attempt ?? 1) + 1 } };
    case "grace":
      return { at, type: "access_ended", detail: `${name} ended, unpaid`, account: free(a, "canceled") };
  }
}

/** All transitions up to `until`, in order. */
export function run(a: Account, until: Date, env: Env): Step[] {
  const out: Step[] = [];
  let cur = a;
  for (let i = 0; i < 400; i++) {
    const s = step(cur, until, env);
    if (!s) break;
    out.push(s);
    cur = s.account;
  }
  return out;
}

export interface Segment { from: string; to: string; status: Account["status"]; access: Access; periodStart: string; periodEnd: string }

/**
 * Access from `from` to `until`, cut wherever it changes: a lifecycle step, a
 * grant starting or ending, a credit expiring.
 */
export function forecast(a: Account, rules: Rule[], from: Date, until: Date, env: Env): { steps: Step[]; segments: Segment[] } {
  const steps = run(a, until, env);
  const cuts = new Set<number>([from.getTime()]);
  for (const s of steps) cuts.add(Math.max(from.getTime(), Date.parse(s.at)));
  for (const r of rules) {
    if (r.revoked_at) continue;
    for (const t of [r.starts_at, r.ends_at]) if (t && Date.parse(t) > from.getTime() && Date.parse(t) < until.getTime()) cuts.add(Date.parse(t));
  }
  const points = [...cuts].sort((x, y) => x - y);
  const segments = points.map((t, i) => {
    const at = new Date(t);
    const acct = steps.filter((s) => Date.parse(s.at) <= t).at(-1)?.account ?? a;
    const w = usageWindow(acct, at);
    return { from: at.toISOString(), to: new Date(points[i + 1] ?? until.getTime()).toISOString(), status: acct.status, access: resolveAccess(acct, rules, at), periodStart: w.start.toISOString(), periodEnd: w.end.toISOString() };
  });
  return { steps, segments };
}

export interface ChangePreview {
  when: "now" | "period_end";
  effectiveAt: string;
  lines: InvoiceLine[];
  dueNowCents: number;
  nextInvoiceCents: number;
  nextInvoiceAt: string;
}

/**
 * Price a plan change. Upgrades apply now and are prorated to the second on
 * the current period; downgrades wait for the period end, because the customer
 * has already paid for it.
 */
export function previewChange(a: Account, plan: PlanId, now: Date, rate: number): ChangePreview {
  const paying = a.status === "active" && a.plan !== "free";
  if (!paying) {
    const inv = invoice("start", "paid", [{ label: `${PLANS[plan].name}, monthly`, cents: planPrice(plan, rate) }], a.balance_cents ?? 0);
    return { when: "now", effectiveAt: now.toISOString(), lines: inv.draft.lines, dueNowCents: inv.draft.totalCents, nextInvoiceCents: planPrice(plan, rate), nextInvoiceAt: addMonths(now, 1).toISOString() };
  }
  const { start, end } = usageWindow(a, now);
  const next = { nextInvoiceCents: planPrice(plan, rate), nextInvoiceAt: end.toISOString() };
  if (PLANS[plan].monthlyCents <= PLANS[a.plan].monthlyCents) return { when: "period_end", effectiveAt: end.toISOString(), lines: [], dueNowCents: 0, ...next };
  const left = (end.getTime() - now.getTime()) / (end.getTime() - start.getTime());
  const days = Math.max(1, Math.round((end.getTime() - now.getTime()) / DAY));
  const inv = invoice(
    "change", "paid",
    [
      { label: `${PLANS[plan].name}, ${days} days left`, cents: Math.round(planPrice(plan, rate) * left) },
      { label: `Unused ${PLANS[a.plan].name}`, cents: -Math.round(planPrice(a.plan, rate) * left) },
    ],
    a.balance_cents ?? 0,
  );
  return { when: "now", effectiveAt: now.toISOString(), lines: inv.draft.lines, dueNowCents: inv.draft.totalCents, ...next };
}
