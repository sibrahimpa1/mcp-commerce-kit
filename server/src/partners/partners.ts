import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Router, json, type Request } from "express";
import { z } from "zod";
import { nowIso, type DB } from "../db.js";
import { addMonths, createAccount, findAccountByEmail, getAccount, monthKey, setPlan, trackFunnel, type Account } from "../accounts.js";
import { PLANS, PARTNER_DEFAULTS, exGst, type PlanId } from "../billing/plans.js";
import { recordRevenue } from "../billing/stripe.js";
import { rateLimit } from "../http.js";
import type { Config } from "../config.js";

/**
 * The agency channel. Two commercial models, because AI agencies split into two camps:
 *
 *  reseller  The agency owns the client relationship and the bill. It pays us
 *            wholesale (retail minus a discount), sets its own client price, and
 *            can white-label the connector name its clients see.
 *  referral  The agency introduces the client; we bill the client at retail and
 *            pay the agency a revenue share for the first 12 months.
 */
export interface Partner {
  id: string;
  name: string;
  model: "reseller" | "referral";
  white_label_name: string | null;
  wholesale_discount: number;
  rev_share: number;
  region: string;
  created_at: string;
}

/** Everything except the key hash, which must never reach a response. */
const PUBLIC_COLUMNS = "id, name, model, white_label_name, wholesale_discount, rev_share, region, created_at";
const CLIENT_COLUMNS = "id, email, business_name, plan, status, region, channel, trial_ends_at, created_at";

const hashKey = (k: string) => createHash("sha256").update(k).digest("hex");

export function createPartner(
  db: DB,
  p: { name: string; model: Partner["model"]; whiteLabelName?: string; region?: string; synthetic?: boolean },
): { partner: Partner; apiKey: string } {
  const id = `ptn_${randomUUID().slice(0, 10)}`;
  const apiKey = `wpk_test_${randomBytes(18).toString("base64url")}`;
  db.prepare(
    `INSERT INTO partners (id, name, model, api_key_hash, white_label_name, wholesale_discount, rev_share, region, synthetic, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, p.name, p.model, hashKey(apiKey), p.whiteLabelName ?? null,
    PARTNER_DEFAULTS.wholesaleDiscount, PARTNER_DEFAULTS.revShare, p.region ?? "AU", p.synthetic ? 1 : 0, nowIso(),
  );
  return { partner: db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM partners WHERE id = ?`).get(id) as Partner, apiKey };
}

export function partnerFromKey(db: DB, apiKey: string | undefined): Partner | undefined {
  if (!apiKey) return undefined;
  return db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM partners WHERE api_key_hash = ?`).get(hashKey(apiKey)) as Partner | undefined;
}

/** Name the end user sees: on the consent screen, in serverInfo and in tool text. */
export function brandFor(db: DB, acct: Pick<Account, "partner_id"> | undefined): string {
  if (!acct?.partner_id) return "Wattle";
  const p = db.prepare("SELECT white_label_name, model FROM partners WHERE id = ?").get(acct.partner_id) as
    | { white_label_name: string | null; model: string }
    | undefined;
  return p?.model === "reseller" && p.white_label_name ? p.white_label_name : "Wattle";
}

/** The reseller that bills this account, if one does. Its clients never see our prices. */
export function resellerOf(db: DB, acct: Pick<Account, "partner_id">): string | null {
  if (!acct.partner_id) return null;
  return (db.prepare("SELECT name FROM partners WHERE id = ? AND model = 'reseller'").get(acct.partner_id) as { name: string } | undefined)?.name ?? null;
}

export function partnerStatement(db: DB, partner: Partner, period: string) {
  const lines = db
    .prepare(
      `SELECT l.*, a.email, a.business_name, a.plan FROM partner_ledger l JOIN accounts a ON a.id = l.account_id
       WHERE l.partner_id = ? AND l.period = ? ORDER BY a.email`,
    )
    .all(partner.id, period) as Array<{ account_id: string; email: string; business_name: string | null; plan: PlanId; retail_cents: number; net_revenue_cents: number; partner_earnings_cents: number }>;
  const sum = (k: "retail_cents" | "net_revenue_cents" | "partner_earnings_cents") => lines.reduce((s, l) => s + l[k], 0);
  return {
    partner: { id: partner.id, name: partner.name, model: partner.model },
    period,
    currency: "AUD",
    lines,
    totals: {
      clientRetailCents: sum("retail_cents"),
      ourNetRevenueCents: sum("net_revenue_cents"),
      partnerEarningsCents: sum("partner_earnings_cents"),
    },
    explanation:
      partner.model === "reseller"
        ? `You pay wholesale (${Math.round(partner.wholesale_discount * 100)}% off retail, ex GST) for each active client. The margin is yours.`
        : `You earn ${Math.round(partner.rev_share * 100)}% of net revenue (ex GST) for each referred client's first ${PARTNER_DEFAULTS.revShareMonths} months.`,
  };
}

const ProvisionSchema = z.object({
  email: z.email(),
  businessName: z.string().min(1).max(120),
  plan: z.enum(["free", "pro", "business"]).default("free"),
  region: z.enum(["AU", "NZ", "GB"]).default("AU"),
});

export function partnerRouter(cfg: Config, db: DB): Router {
  const r = Router();
  r.use("/partner/v1", rateLimit(120), json({ limit: "32kb" }));
  const auth = (req: Request) => partnerFromKey(db, req.header("authorization")?.replace(/^Bearer\s+/i, ""));

  r.get("/partner/v1/me", (req, res) => {
    const p = auth(req);
    if (!p) { res.status(401).json({ error: "invalid partner key" }); return; }
    res.json(p);
  });

  /** Provision a client sub-account. The client then connects in Claude and signs in with this email. */
  r.post("/partner/v1/clients", (req, res) => {
    const p = auth(req);
    if (!p) { res.status(401).json({ error: "invalid partner key" }); return; }
    const parsed = ProvisionSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: z.prettifyError(parsed.error) }); return; }
    const { email, businessName, plan, region } = parsed.data;
    if (findAccountByEmail(db, email)) { res.status(409).json({ error: "an account with this email already exists" }); return; }
    const acct = db.transaction(() => {
    const acct = createAccount(db, { email, businessName, region, channel: "partner", partnerId: p.id });
    if (plan !== "free") {
      if (p.model === "reseller") {
        // Reseller pays us; the client is active immediately with no checkout step.
        const start = new Date();
        const cents = Math.round(PLANS[plan].monthlyCents * (1 - p.wholesale_discount));
        setPlan(db, acct.id, plan, "active", {
          periodStart: start.toISOString(), periodEnd: addMonths(start, 1).toISOString(),
          ...(cfg.demoBilling ? { customerId: `cus_demo_${acct.id.slice(5)}`, subscriptionId: `sub_demo_${randomUUID().slice(0, 12)}` } : {}),
        });
        db.prepare("INSERT INTO billing_invoices (account_id, kind, status, lines, total_cents, created_at) VALUES (?, 'start', 'paid', ?, ?, ?)").run(acct.id, JSON.stringify([{ label: `${PLANS[plan].name}, monthly`, cents }]), cents, start.toISOString());
        trackFunnel(db, acct.id, "converted", { plan, via: "partner_reseller" });
        recordRevenue(db, getAccount(db, acct.id)!, PLANS[plan].monthlyCents, exGst(PLANS[plan].monthlyCents), monthKey());
      }
      // Referral clients pick and pay for a plan themselves, through the normal in-chat upgrade.
    }
    return acct;
    })();
    res.status(201).json({
      account: db.prepare(`SELECT ${CLIENT_COLUMNS} FROM accounts WHERE id = ?`).get(acct.id),
      connect: {
        mcpUrl: cfg.mcpUrl,
        connectorName: p.model === "reseller" && p.white_label_name ? p.white_label_name : "Wattle",
        instructions:
          "In Claude: Settings → Connectors → Add custom connector, paste the MCP URL, then sign in with the email above. " +
          "Claude Code: claude mcp add --transport http wattle " + cfg.mcpUrl,
      },
    });
  });

  r.get("/partner/v1/clients", (req, res) => {
    const p = auth(req);
    if (!p) { res.status(401).json({ error: "invalid partner key" }); return; }
    res.json(db.prepare(`SELECT ${CLIENT_COLUMNS} FROM accounts WHERE partner_id = ? ORDER BY created_at DESC`).all(p.id));
  });

  r.get("/partner/v1/statement", (req, res) => {
    const p = auth(req);
    if (!p) { res.status(401).json({ error: "invalid partner key" }); return; }
    const period = String(req.query.period ?? monthKey());
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) { res.status(400).json({ error: "period must be YYYY-MM" }); return; }
    res.json(partnerStatement(db, p, period));
  });

  return r;
}
