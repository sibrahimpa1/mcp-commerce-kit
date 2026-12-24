import type { DB } from "../db.js";
import { PLANS, exGst, type PlanId } from "../billing/plans.js";

/**
 * Replay a new price book over what customers actually used. Every paying
 * account's real month is billed twice, with today's prices and with the
 * proposed ones, so the result names the accounts whose bill moves instead of
 * averaging them away.
 *
 * One assumption is left, and it is an input: how many leave when their bill
 * rises (elasticity e: a bill r times as high keeps r^-e of them). The
 * break-even value says how wrong that guess may be before the change loses money.
 */
export interface PriceBook { proPrice: number; businessPrice: number; proIncluded: number; businessIncluded: number; proOverage: number; businessOverage: number; freeQuota: number }
export interface ReplayInput extends PriceBook {
  elasticity: number;
  /** all: everyone moves | cap: nobody's bill rises by more than capPct | keep: existing customers keep today's prices */
  policy: "all" | "cap" | "keep";
  capPct: number;
}
export const CURRENT_BOOK: PriceBook = {
  proPrice: PLANS.pro.monthlyCents / 100, businessPrice: PLANS.business.monthlyCents / 100,
  proIncluded: PLANS.pro.includedCalls, businessIncluded: PLANS.business.includedCalls,
  proOverage: PLANS.pro.overageCentsPerCall, businessOverage: PLANS.business.overageCentsPerCall,
  freeQuota: PLANS.free.includedCalls,
};

export interface UsageRow { id: string; email: string; business: string | null; plan: "pro" | "business"; calls: number }
export interface Bill { base: number; overage: number; total: number }

export function bill(plan: Exclude<PlanId, "free">, calls: number, b: PriceBook): Bill {
  const [price, included, over] = plan === "pro" ? [b.proPrice, b.proIncluded, b.proOverage] : [b.businessPrice, b.businessIncluded, b.businessOverage];
  const base = Math.round(price * 100);
  const overage = Math.round(Math.max(0, calls - included) * over);
  return { base, overage, total: base + overage };
}

export interface ReplayRow extends UsageRow { nowCents: number; newCents: number; changePct: number; stay: number; atRiskCents: number; cheaperOn: "pro" | "business" | null }

export function replayAccounts(rows: UsageRow[], input: ReplayInput): ReplayRow[] {
  return rows.map((r) => {
    const now = bill(r.plan, r.calls, CURRENT_BOOK).total;
    let next = bill(r.plan, r.calls, input).total;
    if (input.policy === "keep") next = Math.min(next, now);
    if (input.policy === "cap") next = Math.min(next, Math.round(now * (1 + input.capPct / 100)));
    const ratio = now ? next / now : 1;
    const stay = ratio > 1 ? Math.pow(ratio, -input.elasticity) : 1;
    const other = r.plan === "pro" ? "business" : "pro";
    return {
      ...r, nowCents: now, newCents: next, changePct: ratio - 1, stay,
      // What we stand to lose is what the customer pays today.
      atRiskCents: Math.round(now * (1 - stay)),
      cheaperOn: bill(other, r.calls, input).total < next ? other : null,
    };
  });
}

/** Net monthly result, ex GST, for one elasticity. */
const net = (rows: ReplayRow[], e: number) => rows.reduce((s, r) => s + (r.newCents > r.nowCents ? r.newCents * Math.pow(r.newCents / r.nowCents, -e) : r.newCents) - r.nowCents, 0);

/** The elasticity at which the change stops paying. null when it never does (or never could). */
export function breakEven(rows: ReplayRow[]): number | null {
  if (net(rows, 0) <= 0 || net(rows, 20) >= 0) return null;
  let lo = 0, hi = 20;
  for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (net(rows, mid) > 0) lo = mid; else hi = mid; }
  return lo;
}

export const BINS = [-Infinity, -0.25, -0.1, -0.001, 0.001, 0.1, 0.25, 0.5, Infinity];

export function summarise(rows: ReplayRow[]) {
  const sum = (f: (r: ReplayRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  const up = rows.filter((r) => r.newCents > r.nowCents), down = rows.filter((r) => r.newCents < r.nowCents);
  const today = sum((r) => r.nowCents), expected = sum((r) => r.newCents * r.stay);
  return {
    accounts: rows.length, up: up.length, down: down.length, same: rows.length - up.length - down.length,
    todayCents: exGst(today), ifAllStayCents: exGst(sum((r) => r.newCents)), expectedCents: exGst(expected), changeCents: exGst(expected - today),
    atRiskCents: exGst(sum((r) => r.atRiskCents)), leaving: sum((r) => 1 - r.stay),
    breakEven: breakEven(rows),
    bins: BINS.slice(0, -1).map((from, i) => ({ from: Number.isFinite(from) ? from : null, to: Number.isFinite(BINS[i + 1]) ? BINS[i + 1] : null, n: rows.filter((r) => r.changePct >= from && r.changePct < BINS[i + 1]).length })),
  };
}

export function usageRows(db: DB, month: string): UsageRow[] {
  return db
    .prepare(
      `SELECT a.id, a.email, a.business_name AS business, r.plan, r.calls FROM revenue_months r JOIN accounts a ON a.id = r.account_id
       WHERE r.month = ? AND r.plan IN ('pro','business') AND r.mrr_cents > 0 AND a.status IN ('active','past_due') ORDER BY a.id`,
    )
    .all(month) as UsageRow[];
}

export function freeCap(db: DB, month: string, quota: number) {
  const q = (n: number) => (db.prepare("SELECT COUNT(*) AS n FROM revenue_months WHERE month = ? AND plan = 'free' AND calls >= ?").get(month, n) as { n: number }).n;
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM revenue_months WHERE month = ? AND plan = 'free' AND calls > 0").get(month) as { n: number };
  return { accounts: n, nowAtCap: q(CURRENT_BOOK.freeQuota), newAtCap: q(quota) };
}

export function replay(db: DB, input: ReplayInput, months: string[]) {
  const last = months[months.length - 1];
  const rows = replayAccounts(usageRows(db, last), input);
  return {
    month: last,
    summary: summarise(rows),
    /** The same change replayed on earlier months: a result that only holds in one month is luck. */
    byMonth: months.map((m) => { const s = summarise(replayAccounts(usageRows(db, m), input)); return { month: m, accounts: s.accounts, changeCents: s.changeCents, atRiskCents: s.atRiskCents }; }),
    free: freeCap(db, last, input.freeQuota),
    rows: rows.sort((a, b) => b.atRiskCents - a.atRiskCents || Math.abs(b.newCents - b.nowCents) - Math.abs(a.newCents - a.nowCents) || a.id.localeCompare(b.id)),
  };
}
