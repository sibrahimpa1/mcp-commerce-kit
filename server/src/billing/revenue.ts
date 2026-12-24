import type { DB } from "../db.js";
import { monthKey, type Account } from "../accounts.js";
import { PARTNER_DEFAULTS } from "./plans.js";

/** Book a paid invoice as MRR and, for partner-sourced accounts, a settlement line. */
export function recordRevenue(db: DB, acct: Account, paidCents: number, netCents: number, month = monthKey()) {
  const plan = acct.plan;
  db.prepare(
    `INSERT INTO revenue_months (account_id, month, plan, mrr_cents) VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, month) DO UPDATE SET plan = excluded.plan, mrr_cents = excluded.mrr_cents`,
  ).run(acct.id, month, plan, netCents);
  if (!acct.partner_id) return;
  const partner = db.prepare("SELECT * FROM partners WHERE id = ?").get(acct.partner_id) as
    | { id: string; model: "reseller" | "referral"; wholesale_discount: number; rev_share: number }
    | undefined;
  if (!partner) return;
  // Reseller: the partner paid us wholesale and keeps the margin it sets on top.
  // Referral: the client paid us retail and the partner earns a share for 12 months.
  const net = partner.model === "reseller" ? Math.round(netCents * (1 - partner.wholesale_discount)) : netCents;
  const earnings =
    partner.model === "reseller"
      ? netCents - net
      : withinRevShareWindow(acct.created_at, month)
        ? Math.round(netCents * partner.rev_share)
        : 0;
  db.prepare(
    `INSERT INTO partner_ledger (partner_id, account_id, period, retail_cents, net_revenue_cents, partner_earnings_cents)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(partner_id, account_id, period) DO UPDATE SET retail_cents = excluded.retail_cents,
       net_revenue_cents = excluded.net_revenue_cents, partner_earnings_cents = excluded.partner_earnings_cents`,
  ).run(partner.id, acct.id, month, paidCents, partner.model === "reseller" ? net : netCents - earnings, earnings);
}

function withinRevShareWindow(createdAt: string, month: string) {
  const start = new Date(createdAt);
  const [y, m] = month.split("-").map(Number);
  const months = (y - start.getUTCFullYear()) * 12 + (m - 1 - start.getUTCMonth());
  return months < PARTNER_DEFAULTS.revShareMonths;
}
