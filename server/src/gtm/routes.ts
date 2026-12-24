import { Router, json, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { rateLimit, safeEqual, sameOriginOnly } from "../http.js";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import type { BillingProvider } from "../billing/stripe.js";
import { PLANS, PARTNER_DEFAULTS, TRIAL_DAYS } from "../billing/plans.js";
import { createPartner } from "../partners/partners.js";
import * as m from "./metrics.js";
import { CURVES, DEFAULT_BASELINE, DEFAULT_LEVERS, project, type Baseline, type Levers } from "./simulator.js";

/** Calibrate the simulator's baseline from the observed funnel. */
export function calibratedBaseline(db: DB): Baseline {
  const f = m.funnel(db);
  const by = (s: string) => f.find((x) => x.stage === s)!.count;
  const o = m.overview(db);
  const usage = m.usageByPlan(db).plans.find((p) => p.plan === "pro");
  const activated = by("activated");
  const trials = by("trial_started");
  const directConv = (db.prepare("SELECT COUNT(*) AS n FROM funnel_events WHERE type = 'converted' AND meta LIKE '%upgrade_prompt%'").get() as { n: number }).n;
  const paidMix = db.prepare("SELECT plan, COUNT(*) AS n FROM accounts WHERE status = 'active' GROUP BY plan").all() as Array<{ plan: string; n: number }>;
  const paidTotal = paidMix.reduce((s, r) => s + r.n, 0);
  const churnMonths = db
    .prepare("SELECT COUNT(*) AS n FROM revenue_months WHERE mrr_cents > 0 AND month < ?")
    .get(m.currentMonth()) as { n: number };
  const churned = (db.prepare("SELECT COUNT(*) AS n FROM funnel_events WHERE type = 'churned'").get() as { n: number }).n;
  const share = (x: number, d: number, fallback: number) => (d > 20 ? x / d : fallback);
  const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    ...DEFAULT_BASELINE,
    startingPaying: n("SELECT COUNT(*) AS n FROM accounts WHERE status = 'active' AND plan != 'free'"),
    startingPartnerPaying: n("SELECT COUNT(*) AS n FROM accounts WHERE status = 'active' AND plan != 'free' AND partner_id IS NOT NULL"),
    activation: share(activated, by("installed"), DEFAULT_BASELINE.activation),
    trialStart: share(trials, activated, DEFAULT_BASELINE.trialStart),
    trialToPaid: o.trialToPaid || DEFAULT_BASELINE.trialToPaid,
    directPaid: share(directConv, activated - trials, DEFAULT_BASELINE.directPaid),
    businessMix: share(paidMix.find((r) => r.plan === "business")?.n ?? 0, paidTotal, DEFAULT_BASELINE.businessMix),
    churn: share(churned, churnMonths.n, DEFAULT_BASELINE.churn),
    proOverageCentsPerAcct: usage && usage.accounts ? Math.round(usage.overageRevenueCents / usage.accounts) : DEFAULT_BASELINE.proOverageCentsPerAcct,
  };
}

/** Today's levers: the price book, plus install volume and partner mix from the last 30 days. */
export function calibratedLevers(db: DB): Levers {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const rows = db
    .prepare("SELECT a.channel, COUNT(*) AS n FROM funnel_events f JOIN accounts a ON a.id = f.account_id WHERE f.type = 'installed' AND f.created_at >= ? GROUP BY a.channel")
    .all(since) as Array<{ channel: string; n: number }>;
  const total = rows.reduce((s, r) => s + r.n, 0);
  if (total < 50) return DEFAULT_LEVERS;
  const partner = rows.find((r) => r.channel === "partner")?.n ?? 0;
  return { ...DEFAULT_LEVERS, monthlyInstalls: Math.round(total / 10) * 10, partnerShare: Math.round((partner / total) * 20) / 20 };
}

const LeversSchema = z.object({
  proPrice: z.number().min(5).max(200),
  businessPrice: z.number().min(10).max(500),
  freeQuota: z.number().int().min(0).max(1000),
  trialDays: z.number().int().min(0).max(60),
  overageCents: z.number().min(0).max(20),
  partnerShare: z.number().min(0).max(0.8),
  monthlyInstalls: z.number().min(10).max(100_000),
  installGrowth: z.number().min(-0.2).max(0.5),
});

export function gtmRouter(cfg: Config, db: DB, billing: BillingProvider): Router {
  const r = Router();
  const admin = (req: Request, res: Response, next: NextFunction) => {
    if (!cfg.adminKey || safeEqual(req.header("x-admin-key"), cfg.adminKey)) return next();
    res.status(401).json({ error: "admin key required" });
  };
  r.use("/api", rateLimit(600), sameOriginOnly);
  r.use("/api/gtm", admin, json({ limit: "32kb" }));

  r.get("/api/plans", (_req, res) => res.json({ plans: Object.values(PLANS), trialDays: TRIAL_DAYS, partner: PARTNER_DEFAULTS, currency: "AUD", pricesIncludeGst: true }));
  r.get("/api/gtm/overview", (_req, res) => res.json({ ...m.overview(db), billingMode: billing.mode, mcpUrl: cfg.mcpUrl }));
  r.get("/api/gtm/funnel", (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    res.json({ all: m.funnel(db, { region: q.region }), byChannel: m.funnelByChannel(db) });
  });
  r.get("/api/gtm/revenue", (_req, res) => res.json({ months: m.revenueByMonth(db), installs: m.installsByWeek(db) }));
  r.get("/api/gtm/usage", (_req, res) => res.json(m.usageByPlan(db)));
  r.get("/api/gtm/partners", (_req, res) => res.json(m.partnersReport(db)));
  r.get("/api/gtm/events", (_req, res) => res.json(m.recentLiveEvents(db)));

  r.get("/api/gtm/simulator", (_req, res) => {
    const baseline = calibratedBaseline(db);
    const levers = calibratedLevers(db);
    res.json({ levers, baseline, projection: project(levers, baseline), curves: Object.keys(CURVES) });
  });
  r.post("/api/gtm/simulate", (req, res) => {
    const parsed = LeversSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: z.prettifyError(parsed.error) }); return; }
    const baseline = calibratedBaseline(db);
    res.json({ baseline: project(calibratedLevers(db), baseline), scenario: project(parsed.data, baseline) });
  });

  // Demo helper: mint a partner API key to try the partner provisioning API.
  r.post("/api/gtm/demo-partner", (req, res) => {
    const model = req.body?.model === "referral" ? "referral" : "reseller";
    const { partner, apiKey } = createPartner(db, {
      name: String(req.body?.name ?? "Demo Agency").slice(0, 80),
      model,
      whiteLabelName: model === "reseller" ? String(req.body?.whiteLabelName ?? "Demo Agency Assistant").slice(0, 80) : undefined,
    });
    res.status(201).json({ partner, apiKey, note: "Shown once. Use as: Authorization: Bearer <apiKey> on /partner/v1/*" });
  });

  return r;
}
