import type { DB } from "../db.js";
import { PLANS, exGst, type PlanId } from "../billing/plans.js";

/**
 * GTM read models. Everything is computed from two raw sources: funnel_events
 * (what each account did) and revenue_months (what each account paid and
 * used). Live accounts created by real OAuth sign-ins land in the same tables
 * as the synthetic history, so a demo run shows up on the dashboard at once.
 */
export const STAGES = ["installed", "first_call", "activated", "trial_started", "converted"] as const;
export const STAGE_LABEL: Record<(typeof STAGES)[number], string> = {
  installed: "Connector installed",
  first_call: "First tool call",
  activated: "Activated",
  trial_started: "Trial started",
  converted: "Paid",
};

const count = (db: DB, sql: string, ...p: unknown[]) => (db.prepare(sql).get(...p) as { n: number }).n ?? 0;

export function funnel(db: DB, filter: { channel?: string; region?: string; sinceDays?: number } = {}) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.channel) { where.push("a.channel = ?"); params.push(filter.channel); }
  if (filter.region) { where.push("a.region = ?"); params.push(filter.region); }
  if (filter.sinceDays) { where.push("a.created_at >= ?"); params.push(new Date(Date.now() - filter.sinceDays * 86_400_000).toISOString()); }
  const w = where.length ? `AND ${where.join(" AND ")}` : "";
  const stages = STAGES.map((s) => ({
    stage: s,
    label: STAGE_LABEL[s],
    count: count(db, `SELECT COUNT(DISTINCT f.account_id) AS n FROM funnel_events f JOIN accounts a ON a.id = f.account_id WHERE f.type = ? ${w}`, s, ...params),
  }));
  return stages.map((s, i) => ({
    ...s,
    fromPrevious: i === 0 || !stages[i - 1].count ? 1 : s.count / stages[i - 1].count,
    fromTop: stages[0].count ? s.count / stages[0].count : 0,
  }));
}

export function currentMonth() { return new Date().toISOString().slice(0, 7); }
export function lastFullMonth() {
  const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
}

export function overview(db: DB) {
  const month = currentMonth();
  const paying = count(db, "SELECT COUNT(*) AS n FROM accounts WHERE status = 'active' AND plan != 'free'");
  const trialing = count(db, "SELECT COUNT(*) AS n FROM accounts WHERE status = 'trialing'");
  // From the plans people are on now. The booked months fill up as accounts renew, so on the 1st this month is nearly empty.
  const mrr = (db.prepare("SELECT plan, COUNT(*) AS n FROM accounts WHERE status = 'active' AND plan != 'free' GROUP BY plan").all() as { plan: PlanId; n: number }[]).reduce((s, r) => s + r.n * exGst(PLANS[r.plan].monthlyCents), 0);
  const usageRev = count(db, "SELECT COALESCE(SUM(usage_cents),0) AS n FROM revenue_months WHERE month = ?", lastFullMonth());
  const f = funnel(db);
  const by = (s: string) => f.find((x) => x.stage === s)!.count;
  const churned30 = count(db, "SELECT COUNT(*) AS n FROM funnel_events WHERE type = 'churned' AND created_at >= ?", new Date(Date.now() - 30 * 86_400_000).toISOString());
  const prompts = count(db, "SELECT COUNT(*) AS n FROM funnel_events WHERE type = 'upgrade_prompt'");
  const promptConv = count(
    db,
    `SELECT COUNT(DISTINCT p.account_id) AS n FROM funnel_events p JOIN funnel_events c ON c.account_id = p.account_id AND c.type IN ('trial_started','converted') AND c.created_at >= p.created_at WHERE p.type = 'upgrade_prompt'`,
  );
  return {
    month,
    mrrCents: mrr,
    arrCents: mrr * 12,
    usageRevenueLastMonthCents: usageRev,
    payingAccounts: paying,
    trialingAccounts: trialing,
    arpaCents: paying ? Math.round(mrr / paying) : 0,
    installs: by("installed"),
    activationRate: by("installed") ? by("activated") / by("installed") : 0,
    trialToPaid: rateTrialToPaid(db),
    installToPaid: by("installed") ? by("converted") / by("installed") : 0,
    churn30d: paying ? churned30 / (paying + churned30) : 0,
    upgradePrompts: prompts,
    upgradePromptToTrialOrPaid: prompts ? promptConv / count(db, "SELECT COUNT(DISTINCT account_id) AS n FROM funnel_events WHERE type = 'upgrade_prompt'") : 0,
  };
}

/** Only trials that have finished count, so recent trials don't drag the rate down. */
export function rateTrialToPaid(db: DB) {
  const cutoff = new Date(Date.now() - 15 * 86_400_000).toISOString();
  const trials = count(db, "SELECT COUNT(*) AS n FROM funnel_events WHERE type = 'trial_started' AND created_at < ?", cutoff);
  const conv = count(
    db,
    `SELECT COUNT(*) AS n FROM funnel_events t JOIN funnel_events c ON c.account_id = t.account_id AND c.type = 'converted'
     WHERE t.type = 'trial_started' AND t.created_at < ?`,
    cutoff,
  );
  return trials ? conv / trials : 0;
}

export function funnelByChannel(db: DB) {
  return ["marketplace", "direct", "partner"].map((channel) => ({ channel, stages: funnel(db, { channel }) }));
}

export function revenueByMonth(db: DB) {
  const rows = db
    .prepare(
      `SELECT r.month, r.plan, a.channel, SUM(r.mrr_cents) AS mrr, SUM(r.usage_cents) AS usage, COUNT(*) AS accounts
       FROM revenue_months r JOIN accounts a ON a.id = r.account_id WHERE r.mrr_cents > 0 OR r.usage_cents > 0
       GROUP BY r.month, r.plan, a.channel ORDER BY r.month`,
    )
    .all() as Array<{ month: string; plan: string; channel: string; mrr: number; usage: number; accounts: number }>;
  const months = [...new Set(rows.map((r) => r.month))].sort();
  return months.map((month) => {
    const m = rows.filter((r) => r.month === month);
    const sum = (f: (r: (typeof m)[number]) => boolean, k: "mrr" | "usage" | "accounts" = "mrr") => m.filter(f).reduce((s, r) => s + r[k], 0);
    return {
      month,
      pro: sum((r) => r.plan === "pro"),
      business: sum((r) => r.plan === "business"),
      usage: sum(() => true, "usage"),
      marketplace: sum((r) => r.channel === "marketplace"),
      direct: sum((r) => r.channel === "direct"),
      partner: sum((r) => r.channel === "partner"),
      paying: sum(() => true, "accounts"),
    };
  });
}

export function installsByWeek(db: DB) {
  const rows = db
    .prepare(
      `SELECT strftime('%Y-%W', f.created_at) AS wk, MIN(substr(f.created_at,1,10)) AS day, a.region, COUNT(*) AS n
       FROM funnel_events f JOIN accounts a ON a.id = f.account_id
       WHERE f.type = 'installed' AND strftime('%Y-%W', f.created_at) < strftime('%Y-%W', 'now') -- skip the partial current week
       GROUP BY wk, a.region ORDER BY wk`,
    )
    .all() as Array<{ wk: string; day: string; region: string; n: number }>;
  const weeks = [...new Set(rows.map((r) => r.wk))];
  return weeks.map((wk) => {
    const w = rows.filter((r) => r.wk === wk);
    return { week: w.map((r) => r.day).sort()[0], AU: w.find((r) => r.region === "AU")?.n ?? 0, NZ: w.find((r) => r.region === "NZ")?.n ?? 0, GB: w.find((r) => r.region === "GB")?.n ?? 0 };
  });
}

export function usageByPlan(db: DB) {
  const month = lastFullMonth();
  const rows = db
    .prepare(`SELECT plan, COUNT(*) AS accounts, SUM(calls) AS calls, SUM(usage_cents) AS usage FROM revenue_months WHERE month = ? GROUP BY plan`)
    .all(month) as Array<{ plan: keyof typeof PLANS; accounts: number; calls: number; usage: number }>;
  const overage = db
    .prepare(`SELECT plan, COUNT(*) AS n FROM revenue_months WHERE month = ? AND usage_cents > 0 GROUP BY plan`)
    .all(month) as Array<{ plan: string; n: number }>;
  const atCap = count(db, `SELECT COUNT(*) AS n FROM revenue_months WHERE month = ? AND plan = 'free' AND calls >= ?`, month, PLANS.free.includedCalls - 5);
  const tools = db
    .prepare(`SELECT tool, outcome, COUNT(*) AS n FROM usage_events GROUP BY tool, outcome ORDER BY n DESC`)
    .all() as Array<{ tool: string; outcome: string; n: number }>;
  return {
    month,
    plans: rows.map((r) => ({
      plan: r.plan,
      accounts: r.accounts,
      calls: r.calls,
      callsPerAccount: r.accounts ? Math.round(r.calls / r.accounts) : 0,
      included: PLANS[r.plan]?.includedCalls ?? 0,
      inOverage: overage.find((o) => o.plan === r.plan)?.n ?? 0,
      overageRevenueCents: r.usage,
    })),
    freeAccountsNearCap: atCap,
    liveToolCalls: tools,
  };
}

export function partnersReport(db: DB) {
  const month = lastFullMonth();
  return db
    .prepare(
      `SELECT p.id, p.name, p.model, p.white_label_name AS whiteLabel, p.region,
         (SELECT COUNT(*) FROM accounts a WHERE a.partner_id = p.id) AS clients,
         (SELECT COUNT(*) FROM accounts a WHERE a.partner_id = p.id AND a.status = 'active') AS paying,
         (SELECT COALESCE(SUM(retail_cents),0) FROM partner_ledger l WHERE l.partner_id = p.id AND l.period = ?) AS retailCents,
         (SELECT COALESCE(SUM(net_revenue_cents),0) FROM partner_ledger l WHERE l.partner_id = p.id AND l.period = ?) AS netCents,
         (SELECT COALESCE(SUM(partner_earnings_cents),0) FROM partner_ledger l WHERE l.partner_id = p.id AND l.period = ?) AS earningsCents
       FROM partners p ORDER BY netCents DESC`,
    )
    .all(month, month, month)
    .map((r: any) => ({ ...r, month }));
}

export function recentLiveEvents(db: DB, limit = 25) {
  return db
    .prepare(
      `SELECT f.type, f.meta, f.created_at, a.email, a.plan, a.channel FROM funnel_events f JOIN accounts a ON a.id = f.account_id
       WHERE a.synthetic = 0 ORDER BY f.id DESC LIMIT ?`,
    )
    .all(limit) as Array<{ type: string; meta: string | null; created_at: string; email: string; plan: string; channel: string }>;
}
