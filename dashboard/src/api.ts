import { useCallback, useEffect, useRef, useState } from "react";

// --- Formatting. Billing runs in UTC, so billing dates are shown in UTC; log times are local.
export const aud = (cents: number, digits = 2) => `${cents < 0 ? "−" : ""}A$${(Math.abs(cents) / 100).toLocaleString("en-AU", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const signedAud = (cents: number, digits = 0) => (Math.round(cents / (digits ? 1 : 100)) === 0 ? aud(0, digits) : `${cents > 0 ? "+" : ""}${aud(cents, digits)}`);
export const pct = (x: number, digits = 0) => `${(x * 100).toFixed(digits)}%`;
export const int = (n: number) => Math.round(n).toLocaleString("en-AU");
export const signedInt = (n: number) => (n > 0 ? `+${int(n)}` : n < 0 ? `−${int(-n)}` : "0");
export const plural = (n: number, one: string, many = `${one}s`) => `${int(n)} ${n === 1 ? one : many}`;
export const DAY = 86_400_000;
export const day = (iso: string | number) => {
  const d = new Date(iso);
  return d.toLocaleDateString("en-AU", { day: "numeric", month: "short", timeZone: "UTC", ...(Math.abs(d.getTime() - Date.now()) < 180 * DAY ? {} : { year: "numeric" }) });
};
export const month = (m: string, long = false) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-AU", { month: long ? "long" : "short", timeZone: "UTC", ...(long ? { year: "numeric" } : {}) });
export const time = (iso: string) => new Date(iso).toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
export const stamp = (iso: string) => `${new Date(iso).toLocaleDateString("en-AU", { day: "numeric", month: "short" })} ${time(iso)}`;
export function ago(iso: string, now = Date.now()) {
  const s = (now - Date.parse(iso)) / 1000, a = Math.abs(s);
  const t = a < 60 ? "a moment" : a < 3600 ? plural(Math.round(a / 60), "minute") : a < 172_800 ? plural(Math.round(a / 3600), "hour") : plural(Math.round(a / 86_400), "day");
  return s >= 0 ? `${t} ago` : `in ${t}`;
}

// --- Requests
export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}
export async function api<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, method === "GET" ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  } catch {
    throw new ApiError("The server can't be reached.", 0);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/session") window.dispatchEvent(new Event("signed-out"));
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `The server answered ${res.status}.`, res.status);
  return data as T;
}

/** Load a path; keep the old data on screen while the next one loads. */
export function useApi<T>(path: string | null, every?: number) {
  const [state, set] = useState<{ path: string | null; data?: T; error?: ApiError }>({ path: null });
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const n = ++seq.current;
    try {
      const data = await api<T>(path);
      if (n === seq.current) set({ path, data });
    } catch (e) {
      if (n === seq.current) set((s) => ({ path, data: s.path === path ? s.data : undefined, error: e as ApiError }));
    }
  }, [path]);
  useEffect(() => {
    void load();
    if (!every) return;
    const t = setInterval(() => { if (!document.hidden) void load(); }, every);
    return () => clearInterval(t);
  }, [load, every]);
  const setData = useCallback((data: T) => { seq.current++; set({ path, data }); }, [path]);
  return { data: state.data, error: state.error, fresh: state.path === path, reload: load, setData };
}

// --- Shapes
export type PlanId = "free" | "pro" | "business";
export type Status = "free" | "trialing" | "active" | "past_due" | "canceled";
export type Feature = "gst_calculator" | "abn_lookup" | "invoice_create" | "invoice_unbranded" | "invoice_finalize" | "bas_estimate" | "abn_bulk";
export const PLAN: Record<PlanId, string> = { free: "Free", pro: "Pro", business: "Business" };
export const STATUS: Record<Status, string> = { free: "Free", trialing: "Trial", active: "Active", past_due: "Overdue", canceled: "Cancelled" };
export const FEATURE: Record<Feature, string> = {
  gst_calculator: "GST calculator", abn_lookup: "ABN lookup", invoice_create: "Draft invoices", invoice_unbranded: "Unbranded invoices",
  invoice_finalize: "Finalise invoices", bas_estimate: "BAS estimate", abn_bulk: "Bulk ABN check",
};
export interface Plan { id: PlanId; name: string; monthlyCents: number; includedCalls: number; overageCentsPerCall: number; features: Feature[] }
export interface Meta { billing: "demo" | "stripe-test"; needsKey: boolean; mcpUrl: string; plans: Plan[] }

export interface ListRow { id: string; name: string; email: string; plan: PlanId; status: Status; clock: boolean; reason: string | null; at: string | null; used: number | null; included: number }
export type Source = { from: "plan"; plan: PlanId } | { from: "grant" | "block"; ruleId: string; reason: string; until: string | null } | { from: "none"; needs: PlanId };
export interface Access {
  plan: PlanId; basis: "free" | "trial" | "paid" | "grace" | "comp"; billedPlan: PlanId; included: number; billedIncluded: number; hardCap: boolean;
  credits: { ruleId: string; left: number; until: string | null }[]; features: Record<Feature, { allowed: boolean; source: Source }>;
}
export interface Rule { id: string; kind: "feature" | "block" | "calls" | "plan"; feature: Feature | null; plan: PlanId | null; amount: number | null; reason: string; starts_at: string; ends_at: string | null; revoked_at: string | null; used?: number }
export interface Segment { from: string; to: string; status: Status; access: Access; periodStart: string; periodEnd: string }
export interface Line { label: string; cents: number }
export interface StepRow { at: string; type: string; detail: string; plan: PlanId; status: Status; invoice?: { status: string; totalCents: number; lines: Line[] } }
export interface Invoice { id: number; kind: string; status: "paid" | "open" | "void"; lines: Line[]; total_cents: number; created_at: string }
export interface Grant { id: string; scope: string; created_at: string; last_used_at: string | null; revoked_at: string | null; revoke_reason: string | null; client: string; registration: string | null; rotations: number; expires_at: number | null }
export interface Activity { at: string; by: string; text: string; undone: boolean; undo: number | null; delivery: number | null }
export interface Detail {
  account: {
    id: string; email: string; business_name: string | null; region: string; channel: string; plan: PlanId; status: Status; version: number; now: string; test_clock: string | null;
    trial_ends_at: string | null; period_end: string | null; grace_ends_at: string | null; cancel_at_period_end: number; pending_plan: PlanId | null; card: "ok" | "declined"; balance_cents: number;
    created_at: string; stripe_customer_id: string | null; stripe_subscription_id: string | null;
  };
  partner: { name: string; model: string; white_label_name: string | null } | null;
  access: Access; rules: Rule[]; rate: number;
  usage: { start: string; end: string; used: number; projected: number; paid: boolean };
  /** Extra calls this period. Null when nothing is charged, or a reseller pays. */
  spend: { spentCents: number; limitCents: number | null; reached: boolean; reachedAt: string | null; projectedCents: number } | null;
  periods: { start: string; end: string; used: number; included: number }[];
  past: { from: string; to: string; status: Status; plan: PlanId }[];
  forecast: Segment[]; steps: StepRow[]; invoices: Invoice[]; grants: Grant[]; activity: Activity[];
}
export type Decision =
  | { allowed: true; plan: PlanId; used: number; overage: boolean; paidBy: "included" | "comp" | "credit" | "overage"; ruleId?: string; billable: boolean }
  | { allowed: false; plan: PlanId; used: number; reason: "feature" | "quota" | "blocked" | "budget"; requiredPlan: PlanId; trialAvailable: boolean };
export type Outcome = "ok" | "gated" | "quota" | "budget" | "error" | "denied";
export interface RequestRow { id: number; at: string; accountId: string | null; business: string | null; email: string | null; client: string | null; method: string; tool: string | null; outcome: Outcome; status: number; ms: number }
export interface RequestDetail extends RequestRow {
  args: unknown; grantId: string | null; whatIf: { plan: PlanId; decision: Decision }[] | null;
  trace: { feature: Feature; used: number; at: string; decision: Decision; account: { plan: PlanId; status: Status; test_clock: string | null; spend_limit_cents?: number | null }; rules: Rule[] } | null;
}
export interface Delivery { id: number; eventId: string | null; type: string; accountId: string | null; business: string | null; email: string | null; created: number | null; at: string; source: string; outcome: string; detail: string | null; replayOf: number | null }
export interface DeliveryDetail extends Delivery { payload: unknown; attempts: { id: number; at: string; source: string; outcome: string; detail: string | null }[] }
