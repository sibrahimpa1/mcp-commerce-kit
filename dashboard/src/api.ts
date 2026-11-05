export const aud = (cents: number, digits = 0) =>
  `A$${(cents / 100).toLocaleString("en-AU", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const pct = (x: number, digits = 1) => `${(x * 100).toFixed(digits)}%`;
export const int = (n: number) => Math.round(n).toLocaleString("en-AU");

export async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}
export async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

export interface Overview {
  month: string; mrrCents: number; arrCents: number; usageRevenueLastMonthCents: number; payingAccounts: number; trialingAccounts: number;
  arpaCents: number; installs: number; activationRate: number; trialToPaid: number; installToPaid: number; churn30d: number;
  upgradePrompts: number; upgradePromptToTrialOrPaid: number; billingMode: string; mcpUrl: string;
}
export interface Stage { stage: string; label: string; count: number; fromPrevious: number; fromTop: number }
export interface FunnelRes { all: Stage[]; byChannel: { channel: string; stages: Stage[] }[] }
export interface RevenueMonth { month: string; pro: number; business: number; usage: number; marketplace: number; direct: number; partner: number; paying: number }
export interface RevenueRes { months: RevenueMonth[]; installs: { week: string; AU: number; NZ: number; GB: number }[] }
export interface UsageRes {
  month: string;
  plans: { plan: string; accounts: number; calls: number; callsPerAccount: number; included: number; inOverage: number; overageRevenueCents: number }[];
  freeAccountsNearCap: number; liveToolCalls: { tool: string; outcome: string; n: number }[];
}
export interface PartnerRow { id: string; name: string; model: string; whiteLabel: string | null; region: string; clients: number; paying: number; retailCents: number; netCents: number; earningsCents: number; month: string }
export interface LiveEvent { type: string; meta: string | null; created_at: string; email: string; plan: string; channel: string }
export interface Levers { proPrice: number; businessPrice: number; freeQuota: number; trialDays: number; overageCents: number; partnerShare: number; monthlyInstalls: number; installGrowth: number }
export interface Projection {
  months: { month: number; installs: number; newPaid: number; paying: number; mrrCents: number; partnerCostCents: number }[];
  summary: { month12MrrCents: number; month12Paying: number; installToPaid: number; activation: number; trialToPaid: number; arpaCents: number; revenue12mCents: number; partnerCost12mCents: number };
}
