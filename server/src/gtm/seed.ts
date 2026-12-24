import type { DB } from "../db.js";
import { PLANS, PARTNER_DEFAULTS, exGst, type PlanId } from "../billing/plans.js";
import { seedConsole } from "./seedConsole.js";
import { createPartner } from "../partners/partners.js";

/**
 * Synthetic go-to-market history: six months of a launch that starts in
 * Australia through the Claude directory and direct traffic, adds an agency
 * partner channel in week 6, then expands to New Zealand (week 12) and the UK
 * (week 18). Every number comes from a seeded PRNG, so the dataset is
 * identical on every machine and in CI.
 *
 * Rates are deliberately in the range public PLG benchmarks report for
 * developer/SMB tools (activation 35–55%, trial→paid 20–35%, monthly churn
 * 2–5%), not tuned to look good.
 */
export function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Channel = "marketplace" | "direct" | "partner";
interface ChannelRates { firstCall: number; activate: number; trial: number; trialToPaid: number; directPaid: number }

export const SEED_RATES: Record<Channel, ChannelRates> = {
  marketplace: { firstCall: 0.81, activate: 0.52, trial: 0.44, trialToPaid: 0.31, directPaid: 0.04 },
  direct: { firstCall: 0.68, activate: 0.47, trial: 0.4, trialToPaid: 0.27, directPaid: 0.06 },
  partner: { firstCall: 0.93, activate: 0.71, trial: 0.3, trialToPaid: 0.38, directPaid: 0.1 },
};
const REGION_FACTOR: Record<string, number> = { AU: 1, NZ: 0.92, GB: 0.78 };
const MONTHLY_CHURN: Record<PlanId, number> = { free: 0, pro: 0.038, business: 0.022 };

const FIRST = ["Saltbush", "Wattle", "Banksia", "Coral", "Harbour", "Outback", "Ironbark", "Lilly Pilly", "Southerly", "Kauri", "Fern", "Thames", "Pohutukawa", "Brindle", "Magpie", "Tasman"];
const LAST = ["Coffee", "Joinery", "Physio", "Electrical", "Bookkeeping", "Landscaping", "Tours", "Bakery", "Plumbing", "Design Studio", "Fitness", "Florist", "Cleaning", "Accounting", "Veterinary", "Builders"];

export function seedIfEmpty(db: DB, now = new Date()): { accounts: number; partners: number } | null {
  const n = (db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE synthetic = 1").get() as { n: number }).n;
  if (n > 0) {
    // A database from before the console existed: add the detail to the accounts it has.
    if (!db.prepare("SELECT 1 FROM usage_daily LIMIT 1").get()) seedConsole(db, now);
    return null;
  }
  return seed(db, now);
}

export function seed(db: DB, now = new Date()) {
  const rand = mulberry32(20261105);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  const DAY = 86_400_000;
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
  const weeks = Math.floor((now.getTime() - start.getTime()) / (7 * DAY));

  const partners = [
    createPartner(db, { name: "Southern Cross AI", model: "reseller", whiteLabelName: "SCX Books Assistant", synthetic: true }).partner,
    createPartner(db, { name: "Mango Automation", model: "referral", synthetic: true }).partner,
    createPartner(db, { name: "Bondi Bots Agency", model: "referral", synthetic: true }).partner,
    createPartner(db, { name: "Ledger & Loop", model: "reseller", whiteLabelName: "Loop Assist", synthetic: true }).partner,
    createPartner(db, { name: "Kiwi Agents Ltd", model: "referral", region: "NZ", synthetic: true }).partner,
  ];

  const insAcct = db.prepare(
    `INSERT INTO accounts (id, email, business_name, plan, status, region, channel, partner_id, period_start, synthetic, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  );
  const insEv = db.prepare("INSERT OR IGNORE INTO funnel_events (account_id, type, meta, created_at) VALUES (?, ?, ?, ?)");
  const insRev = db.prepare("INSERT OR REPLACE INTO revenue_months (account_id, month, plan, mrr_cents, usage_cents, calls) VALUES (?, ?, ?, ?, ?, ?)");
  const insLedger = db.prepare(
    `INSERT OR REPLACE INTO partner_ledger (partner_id, account_id, period, retail_cents, net_revenue_cents, partner_earnings_cents) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const updAcct = db.prepare("UPDATE accounts SET plan = ?, status = ? WHERE id = ?");
  const updTrial = db.prepare("UPDATE accounts SET plan = 'pro', status = 'trialing', trial_ends_at = ? WHERE id = ?");

  let count = 0;
  const run = db.transaction(() => {
    for (let w = 0; w <= weeks; w++) {
      const growth = 1 + w * 0.09;
      const volumes: Array<[Channel, string, number]> = [
        ["marketplace", "AU", 26 * growth],
        ["direct", "AU", 11 * growth],
        ["partner", "AU", w >= 6 ? 3 + (w - 6) * 1.1 : 0],
        ["marketplace", "NZ", w >= 12 ? 4 + (w - 12) * 0.7 : 0],
        ["partner", "NZ", w >= 13 ? 1 + (w - 13) * 0.4 : 0],
        ["marketplace", "GB", w >= 18 ? 6 + (w - 18) * 1.6 : 0],
        ["direct", "GB", w >= 18 ? 2 + (w - 18) * 0.5 : 0],
      ];
      for (const [channel, region, vol] of volumes) {
        const n = Math.round(vol * (0.85 + rand() * 0.3));
        for (let i = 0; i < n; i++) {
          const created = new Date(start.getTime() + (w * 7 + rand() * 7) * DAY);
          if (created > now) continue;
          const id = `acct_s${String(++count).padStart(5, "0")}`;
          const partner =
            channel === "partner" ? (region === "NZ" ? partners[4] : pick(partners.slice(0, 4))) : undefined;
          const biz = `${pick(FIRST)} ${pick(LAST)}`;
          insAcct.run(id, `owner${count}@example.com`, biz, "free", "free", region, channel, partner?.id ?? null, created.toISOString(), created.toISOString());
          const r = SEED_RATES[channel];
          const rf = REGION_FACTOR[region] ?? 1;
          const at = (days: number) => new Date(Math.min(now.getTime(), created.getTime() + days * DAY)).toISOString();
          const ev = (type: string, days: number, meta?: object) => {
            const ts = at(days);
            insEv.run(id, type, meta ? JSON.stringify(meta) : null, ts);
            return ts;
          };
          ev("installed", 0, { client: channel === "marketplace" ? "Claude" : channel === "partner" ? "Claude (partner)" : "Claude Code" });

          let plan: PlanId = "free";
          let paidFrom: Date | null = null;
          let trialEndsAt: string | null = null;
          // Partner resellers provision some clients straight onto paid plans.
          const resellerPaid = partner?.model === "reseller" && rand() < 0.34;
          if (resellerPaid) {
            plan = rand() < 0.75 ? "pro" : "business";
            paidFrom = created;
            ev("converted", 0, { plan, via: "partner_reseller" });
          }
          const age = (now.getTime() - created.getTime()) / DAY;
          if (rand() < r.firstCall) {
            ev("first_call", rand() * 2);
            if (rand() < r.activate * rf) {
              const actDay = 1 + rand() * 6;
              ev("activated", actDay);
              if (!paidFrom && rand() < 0.62) ev("upgrade_prompt", actDay + rand() * 10, { reason: rand() < 0.55 ? "quota" : "feature" });
              if (!paidFrom && rand() < r.trial * rf) {
                const tDay = actDay + rand() * 8;
                ev("trial_started", tDay, { plan: "pro", days: 14 });
                if (age <= tDay + 14 && age > tDay) {
                  trialEndsAt = new Date(created.getTime() + (tDay + 14) * DAY).toISOString();
                } else if (age > tDay + 14 && rand() < r.trialToPaid * rf) {
                  plan = rand() < 0.83 ? "pro" : "business";
                  paidFrom = new Date(created.getTime() + (tDay + 14) * DAY);
                  ev("checkout_started", tDay + 13, { plan });
                  ev("converted", tDay + 14, { plan, via: "trial" });
                }
              } else if (!paidFrom && rand() < r.directPaid) {
                plan = rand() < 0.8 ? "pro" : "business";
                paidFrom = new Date(created.getTime() + (actDay + 3) * DAY);
                ev("checkout_started", actDay + 3, { plan });
                ev("converted", actDay + 3, { plan, via: "upgrade_prompt" });
              }
            }
          }

          // Month-by-month revenue, usage and churn while paid.
          let status: "free" | "active" | "canceled" = paidFrom ? "active" : "free";
          const firstMonth = new Date(Date.UTC(created.getUTCFullYear(), created.getUTCMonth(), 1));
          for (let m = new Date(firstMonth); m <= now; m = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1))) {
            const month = m.toISOString().slice(0, 7);
            const paidThisMonth = paidFrom && status === "active" && paidFrom <= new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 0));
            if (paidThisMonth) {
              const p = PLANS[plan];
              const calls = Math.round(p.includedCalls * (0.25 + rand() * rand() * 1.6));
              const overCents = Math.round(Math.max(0, calls - p.includedCalls) * p.overageCentsPerCall);
              const net = exGst(p.monthlyCents);
              insRev.run(id, month, plan, net, exGst(overCents), calls);
              if (partner) {
                const monthsIn = (m.getUTCFullYear() - created.getUTCFullYear()) * 12 + m.getUTCMonth() - created.getUTCMonth();
                const earn =
                  partner.model === "reseller"
                    ? Math.round(net * PARTNER_DEFAULTS.wholesaleDiscount)
                    : monthsIn < PARTNER_DEFAULTS.revShareMonths ? Math.round(net * PARTNER_DEFAULTS.revShare) : 0;
                insLedger.run(partner.id, id, month, p.monthlyCents, net - earn, earn);
              }
              if (month !== now.toISOString().slice(0, 7) && rand() < MONTHLY_CHURN[plan] * (partner ? 0.6 : 1)) {
                status = "canceled";
                const churnAt = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1 + Math.floor(rand() * 20)));
                if (churnAt <= now) insEv.run(id, "churned", JSON.stringify({ plan }), churnAt.toISOString());
                else status = "active";
              }
            } else if (age > 0) {
              const calls = Math.round(rand() < 0.5 ? rand() * 12 : rand() * 50);
              insRev.run(id, month, "free", 0, 0, calls);
            }
          }
          if (trialEndsAt) updTrial.run(trialEndsAt, id);
          else updAcct.run(status === "active" ? plan : "free", status, id);
        }
      }
    }
  });
  run();
  seedConsole(db, now);
  return { accounts: count, partners: partners.length };
}
