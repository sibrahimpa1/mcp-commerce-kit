/**
 * The price book. Retail prices are in AUD and INCLUDE 10% GST, which is how
 * Australian small businesses expect to see consumer-facing prices.
 *
 * Usage pricing is graduated: every successful tool call on a paid plan is
 * metered, the first `includedCalls` each month cost nothing, and calls above
 * that cost `overageCentsPerCall`. Stripe computes the overage from the meter,
 * so the server only has to report raw counts.
 */
export type PlanId = "free" | "pro" | "business";

export type Feature =
  | "gst_calculator"
  | "abn_lookup"
  | "invoice_create"
  | "invoice_unbranded"
  | "invoice_finalize"
  | "bas_estimate"
  | "abn_bulk";

export interface Plan {
  id: PlanId;
  name: string;
  monthlyCents: number;
  includedCalls: number;
  overageCentsPerCall: number;
  /** Free plan: hard monthly cap (no overage, soft paywall instead). */
  hardCap: boolean;
  features: Feature[];
  pitch: string;
}

const FREE_FEATURES: Feature[] = ["gst_calculator", "abn_lookup", "invoice_create"];

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: "free",
    name: "Free",
    monthlyCents: 0,
    includedCalls: 50,
    overageCentsPerCall: 0,
    hardCap: true,
    features: FREE_FEATURES,
    pitch: "GST maths, ABN checks and draft invoices. 50 tool calls a month.",
  },
  pro: {
    id: "pro",
    name: "Pro",
    monthlyCents: 2900,
    includedCalls: 1000,
    overageCentsPerCall: 2,
    hardCap: false,
    features: [...FREE_FEATURES, "invoice_unbranded", "invoice_finalize", "bas_estimate"],
    pitch: "Unbranded tax invoices, BAS estimates, 1,000 calls included.",
  },
  business: {
    id: "business",
    name: "Business",
    monthlyCents: 7900,
    includedCalls: 5000,
    overageCentsPerCall: 1.5,
    hardCap: false,
    features: [...FREE_FEATURES, "invoice_unbranded", "invoice_finalize", "bas_estimate", "abn_bulk"],
    pitch: "Bulk ABN checks for supplier lists, 5,000 calls included.",
  },
};

/** What calls above the allowance cost, GST included. */
export const overageCents = (plan: PlanId, calls: number) => Math.round(Math.max(0, calls - PLANS[plan].includedCalls) * PLANS[plan].overageCentsPerCall);

/** The most calls in a period that keep extra charges within a limit. */
export function callsWithin(plan: PlanId, limitCents: number): number {
  let n = PLANS[plan].includedCalls + Math.ceil((limitCents + 1) / PLANS[plan].overageCentsPerCall);
  while (overageCents(plan, n) > limitCents) n--;
  return n;
}

export const TRIAL_DAYS = 14;
export const TRIAL_PLAN: PlanId = "pro";

/** Cheapest plan that unlocks a feature: used to phrase upgrade prompts. */
export function cheapestPlanWith(feature: Feature): Plan {
  const order: PlanId[] = ["free", "pro", "business"];
  for (const id of order) if (PLANS[id].features.includes(feature)) return PLANS[id];
  return PLANS.business;
}

export const PARTNER_DEFAULTS = {
  /** Resellers buy at retail minus this discount and set their own client price. */
  wholesaleDiscount: 0.3,
  /** Referral partners earn this share of net (ex-GST) revenue for 12 months. */
  revShare: 0.2,
  revShareMonths: 12,
};

export const exGst = (inclusiveCents: number) => Math.round((inclusiveCents * 10) / 11);
