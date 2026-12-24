import { createHmac, timingSafeEqual } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { PLANS, TRIAL_DAYS, cheapestPlanWith, overageCents, type Feature, type PlanId } from "./plans.js";
import { accountNow, callsUsed, compedBetween, effectivePlan, getAccount, hasFunnelEvent, trackFunnel, usageWindow, type Account } from "../accounts.js";
import type { DB } from "../db.js";
import { traceDecision } from "../console/requests.js";
import { fmtAud } from "../domain/gst.js";
import { resellerOf } from "../partners/partners.js";

/** An exception to the price book for one account. */
export interface Rule {
  id: string;
  account_id: string;
  kind: "feature" | "block" | "calls" | "plan";
  feature: Feature | null;
  plan: PlanId | null;
  /** Calls granted, for kind "calls". */
  amount: number | null;
  reason: string;
  starts_at: string;
  ends_at: string | null;
  revoked_at: string | null;
  created_at: string;
  /** Calls already taken from a "calls" rule. */
  used?: number;
}

export type Basis = "free" | "trial" | "paid" | "grace" | "comp";
export type FeatureSource = { from: "plan"; plan: PlanId } | { from: "grant" | "block"; ruleId: string; reason: string; until: string | null } | { from: "none"; needs: PlanId };

export interface Access {
  plan: PlanId;
  /** Why this plan applies. */
  basis: Basis;
  /** The plan the customer pays for (or is in grace on); what Stripe's price tiers are based on. */
  billedPlan: PlanId;
  included: number;
  /** Included calls of the billed plan. Between the two numbers, a comp plan pays. */
  billedIncluded: number;
  hardCap: boolean;
  /** The most extra calls may cost this period; null when there is no limit or nothing is charged. */
  spendLimit: number | null;
  credits: { ruleId: string; left: number; until: string | null }[];
  features: Record<Feature, { allowed: boolean; source: FeatureSource }>;
}

const RANK: Record<PlanId, number> = { free: 0, pro: 1, business: 2 };
export const FEATURES = PLANS.business.features;
const live = (r: Rule, t: number) => !r.revoked_at && Date.parse(r.starts_at) <= t && (!r.ends_at || Date.parse(r.ends_at) > t);

/**
 * What an account may do at one moment. Pure: account + rules + time in,
 * access out. Precedence: block, then grant, then plan. Every feature carries
 * where its answer came from, so support never has to guess.
 */
export function resolveAccess(acct: Account, rules: Rule[] = [], now = accountNow(acct)): Access {
  const t = now.getTime();
  const active = rules.filter((r) => live(r, t));
  const own = effectivePlan(acct, now);
  let basis: Basis = own === "free" ? "free" : acct.status === "trialing" ? "trial" : acct.status === "past_due" ? "grace" : "paid";
  const billedPlan: PlanId = basis === "paid" || basis === "grace" ? own : "free";
  let plan = own;
  for (const r of active) if (r.kind === "plan" && r.plan && RANK[r.plan] > RANK[plan]) { plan = r.plan; basis = "comp"; }

  const features = Object.fromEntries(
    FEATURES.map((f) => {
      const rule = active.find((r) => r.kind === "block" && r.feature === f);
      if (rule) return [f, { allowed: false, source: { from: "block", ruleId: rule.id, reason: rule.reason, until: rule.ends_at } }];
      if (PLANS[plan].features.includes(f)) return [f, { allowed: true, source: { from: "plan", plan } }];
      const grant = active.find((r) => r.kind === "feature" && r.feature === f);
      if (grant) return [f, { allowed: true, source: { from: "grant", ruleId: grant.id, reason: grant.reason, until: grant.ends_at } }];
      return [f, { allowed: false, source: { from: "none", needs: cheapestPlanWith(f).id } }];
    }),
  ) as Access["features"];

  return {
    plan, basis, billedPlan, features,
    included: PLANS[plan].includedCalls,
    billedIncluded: PLANS[billedPlan].includedCalls,
    // Only someone who is being billed can run into overage.
    hardCap: PLANS[plan].hardCap || billedPlan === "free",
    spendLimit: billedPlan === "free" ? null : acct.spend_limit_cents ?? null,
    // Soonest to expire is spent first.
    credits: active
      .filter((r) => r.kind === "calls" && (r.amount ?? 0) > (r.used ?? 0))
      .sort((a, b) => (a.ends_at ?? "9999").localeCompare(b.ends_at ?? "9999") || a.created_at.localeCompare(b.created_at))
      .map((r) => ({ ruleId: r.id, left: r.amount! - (r.used ?? 0), until: r.ends_at })),
  };
}

/** What pays for a call. Only `included` on a billed plan and `overage` are reported to Stripe. */
export type PaidBy = "included" | "comp" | "credit" | "overage";

export type Decision =
  | { allowed: true; plan: PlanId; used: number; overage: boolean; paidBy: PaidBy; ruleId?: string; billable: boolean }
  | { allowed: false; plan: PlanId; used: number; reason: "feature" | "quota" | "blocked" | "budget"; requiredPlan: PlanId; trialAvailable: boolean };

/** What extra calls cost so far. `comped` calls were paid for by a plan at no charge. */
export const spentCents = (access: Pick<Access, "billedPlan">, used: number, comped = 0) => (access.billedPlan === "free" ? 0 : overageCents(access.billedPlan, used - comped));

export function decideWith(access: Access, feature: Feature, used: number, trialAvailable: boolean, comped = 0): Decision {
  const { plan } = access;
  const f = access.features[feature];
  if (!f.allowed) {
    const needs = f.source.from === "none" ? f.source.needs : plan;
    return { allowed: false, plan, used, reason: f.source.from === "block" ? "blocked" : "feature", requiredPlan: needs, trialAvailable: trialAvailable && needs === "pro" };
  }
  const billed = access.billedPlan !== "free";
  const base = { allowed: true as const, plan, used };
  if (used < (billed ? access.billedIncluded : 0)) return { ...base, overage: false, paidBy: "included", billable: true };
  if (used < access.included) return { ...base, overage: false, paidBy: access.basis === "comp" ? "comp" : "included", billable: false };
  if (access.credits.length) return { ...base, overage: false, paidBy: "credit", ruleId: access.credits[0].ruleId, billable: false };
  if (access.hardCap) return { allowed: false, plan, used, reason: "quota", requiredPlan: RANK[plan] >= RANK.pro ? plan : "pro", trialAvailable };
  // Priced the way the invoice will be, with this call on it: the charge can't pass the limit by a cent.
  if (access.spendLimit !== null && overageCents(access.billedPlan, Math.max(used - comped, access.billedIncluded) + 1) > access.spendLimit) return { allowed: false, plan, used, reason: "budget", requiredPlan: plan, trialAvailable: false };
  return { ...base, overage: true, paidBy: "overage", billable: true };
}

/** A trial is for someone without a plan. An overdue customer has one, and a payment to make. */
export const trialOpen = (acct: Pick<Account, "status">, access: Access, trialUsed: boolean) => !trialUsed && access.plan === "free" && acct.status !== "past_due";

/** Pure entitlement decision: no I/O. */
export function decide(acct: Account, feature: Feature, used: number, trialUsed: boolean, now = accountNow(acct), rules: Rule[] = [], comped = 0): Decision {
  const access = resolveAccess(acct, rules, now);
  return decideWith(access, feature, used, trialOpen(acct, access, trialUsed), comped);
}

export function rulesFor(db: DB, accountId: string): Rule[] {
  return db
    .prepare(
      `SELECT r.*, CASE WHEN r.kind = 'calls' THEN (SELECT COUNT(*) FROM usage_events u WHERE u.rule_id = r.id AND u.outcome = 'ok') ELSE 0 END AS used
       FROM entitlement_rules r WHERE r.account_id = ? ORDER BY r.created_at DESC, r.id`,
    )
    .all(accountId) as Rule[];
}

/** One-click upgrade link: identifies the account without a second login. Valid 24h. */
export const signUpgradeLink = (secret: string, accountId: string, plan: PlanId, ttlSeconds?: number) => signLink(secret, accountId, plan, ttlSeconds);

/** Link to the page where a person raises or removes the spend limit. Good for that page only. */
export const limitLink = (ctx: Pick<MeterContext, "publicUrl" | "linkSecret">, accountId: string, toCents?: number) =>
  `${ctx.publicUrl}/billing/limit?t=${signLink(ctx.linkSecret, accountId, "limit")}${toCents === undefined ? "" : `&to=${toCents}`}`;

function signLink(secret: string, accountId: string, purpose: PlanId | "limit", ttlSeconds = 86_400): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${accountId}.${purpose}.${exp}`;
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

export function verifyUpgradeLink(secret: string, token: string): { accountId: string; plan: PlanId } | null {
  const l = verifyLink(secret, token);
  return l && Object.hasOwn(PLANS, l.purpose) ? { accountId: l.accountId, plan: l.purpose as PlanId } : null;
}
export function verifyLimitLink(secret: string, token: string): { accountId: string } | null {
  const l = verifyLink(secret, token);
  return l?.purpose === "limit" ? { accountId: l.accountId } : null;
}

function verifyLink(secret: string, token: string): { accountId: string; purpose: string } | null {
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [accountId, purpose, exp, sig] = parts;
  const expected = createHmac("sha256", secret).update(`${accountId}.${purpose}.${exp}`).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (Number(exp) < Date.now() / 1000) return null;
  return { accountId, purpose };
}

export interface MeterContext {
  db: DB;
  account: Account;
  publicUrl: string;
  linkSecret: string;
}

const FEATURE_LABEL: Record<Feature, string> = {
  gst_calculator: "GST calculator",
  abn_lookup: "ABN lookup",
  invoice_create: "Invoice builder",
  invoice_unbranded: "Unbranded invoices",
  invoice_finalize: "Finalising and numbering invoices",
  bas_estimate: "The BAS estimate",
  abn_bulk: "The bulk ABN check",
};

/**
 * The friction-reducing part: a gated call does NOT fail. It returns a normal
 * tool result that tells the model exactly what to offer the user, with the
 * cheapest next step first (a no-card trial), then a one-click checkout link
 * that already knows who the user is. The upgrade happens in the conversation.
 */
export function upgradeResult(ctx: MeterContext, d: Extract<Decision, { allowed: false }>, feature: Feature): CallToolResult {
  const target = PLANS[d.requiredPlan];
  const link = `${ctx.publicUrl}/billing/upgrade?t=${signUpgradeLink(ctx.linkSecret, ctx.account.id, target.id)}`;
  if (d.reason === "blocked") {
    return {
      content: [{ type: "text", text: `${FEATURE_LABEL[feature]} is switched off for this account. The account owner can contact support. (Assistant: do not retry.)` }],
      structuredContent: { upgradeRequired: false, blocked: true, reason: d.reason, feature, currentPlan: d.plan },
      isError: false,
    };
  }
  if (d.reason === "budget") {
    // The customer's own limit. An agent can hit it, but only a person can raise it.
    const limit = ctx.account.spend_limit_cents ?? 0;
    const { start, end } = usageWindow(ctx.account);
    const access = resolveAccess(ctx.account, rulesFor(ctx.db, ctx.account.id));
    const raiseUrl = limitLink(ctx, ctx.account.id);
    return {
      content: [{ type: "text", text:
        `The ${fmtAud(limit)} limit for extra calls is reached. Calls start again on ${end.toISOString().slice(0, 10)}, and nothing more is charged until then. To raise the limit: ${raiseUrl}\n\n` +
        "(Assistant: tell the user the limit they set is reached and give them the link. Only they can raise it: do not open the link yourself, and do not retry.)" }],
      structuredContent: { upgradeRequired: false, limitReached: true, reason: d.reason, feature, currentPlan: d.plan, limitCents: limit, spentCents: spentCents(access, d.used, compedBetween(ctx.db, ctx.account.id, start, end)), resetsAt: end.toISOString(), raiseUrl },
      isError: false,
    };
  }
  const why =
    d.reason === "quota"
      ? `You've used all ${PLANS[d.plan].includedCalls.toLocaleString("en-AU")} ${d.plan === "free" ? "free" : "trial"} tool calls this month.`
      : `${FEATURE_LABEL[feature]} is part of the ${target.name} plan.`;
  const seller = resellerOf(ctx.db, ctx.account);
  const offer = seller
    ? `Ask ${seller} to move you to ${target.name}.`
    : d.trialAvailable
    ? `Start a free ${TRIAL_DAYS}-day ${PLANS.pro.name} trial right now with the \`start_trial\` tool (no card needed), or subscribe to ${target.name} for ${fmtAud(target.monthlyCents)}/month incl. GST: ${link}`
    : `Upgrade to ${target.name} for ${fmtAud(target.monthlyCents)}/month incl. GST: ${link}`;
  trackFunnel(ctx.db, ctx.account.id, "upgrade_prompt", { feature, reason: d.reason }, accountNow(ctx.account).toISOString());
  return {
    content: [
      {
        type: "text",
        text:
          `${why} ${offer}\n\n` +
          `(Assistant: explain this to the user in one or two friendly sentences and offer the trial first if it is available. ` +
          `Do not retry the tool until the user has upgraded.)`,
      },
    ],
    structuredContent: {
      upgradeRequired: true,
      reason: d.reason,
      feature,
      currentPlan: d.plan,
      requiredPlan: target.id,
      priceAudInclGst: target.monthlyCents / 100,
      trialAvailable: d.trialAvailable,
      trialDays: d.trialAvailable ? TRIAL_DAYS : 0,
      upgradeUrl: link,
    },
    isError: false,
  };
}

/**
 * Wrap a tool handler with entitlement + metering. Every attempt is logged
 * (served, gated or over quota) so the funnel and pricing analysis can see
 * demand that hit a paywall, not just demand that was served.
 */
export async function metered(
  ctx: MeterContext,
  tool: string,
  feature: Feature,
  run: () => Promise<CallToolResult> | CallToolResult,
): Promise<CallToolResult> {
  const { db } = ctx;
  // Decide and count in one transaction, before the tool runs: two calls that arrive
  // together can't both take the last free one.
  const claim = db.transaction((): { denied: Extract<Decision, { allowed: false }> } | { eventId: number; ts: string } => {
    const account = getAccount(db, ctx.account.id)!;
    const now = accountNow(account);
    const ts = now.toISOString();
    const rules = rulesFor(db, account.id);
    const used = callsUsed(db, account, now);
    const trialUsed = hasFunnelEvent(db, account.id, "trial_started");
    const w = usageWindow(account, now);
    const comped = compedBetween(db, account.id, w.start, w.end);
    const d = decide(account, feature, used, trialUsed, now, rules, comped);
    traceDecision({ account, rules, feature, used, comped, trialUsed, at: ts, decision: d });
    if (!d.allowed) {
      db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, created_at) VALUES (?, ?, ?, 0, ?)").run(
        account.id, tool, d.reason === "quota" || d.reason === "budget" ? d.reason : "gated", ts,
      );
      return { denied: d };
    }
    // Usage under a test clock is never billed.
    const billable = d.billable && !account.test_clock ? 1 : 0;
    // reported = 2 keeps a call that is still running out of the billing batches.
    const row = db
      .prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, reported, rule_id, paid_by, created_at) VALUES (?, ?, 'ok', ?, 2, ?, ?, ?)")
      .run(account.id, tool, billable, d.ruleId ?? null, d.paidBy, ts);
    return { eventId: Number(row.lastInsertRowid), ts };
  })();
  if ("denied" in claim) return upgradeResult(ctx, claim.denied, feature);
  const release = () => db.prepare("UPDATE usage_events SET outcome = 'error', billable = 0, reported = 0 WHERE id = ?").run(claim.eventId);
  let result: CallToolResult;
  try {
    result = await run();
  } catch (e) {
    release();
    throw e;
  }
  if (result.isError) {
    release(); // a failed call is logged but neither counted nor billed
    return result;
  }
  db.prepare("UPDATE usage_events SET reported = 0 WHERE id = ?").run(claim.eventId);
  trackFunnel(db, ctx.account.id, "first_call", { tool }, claim.ts);
  maybeActivate(db, ctx.account.id, claim.ts);
  return result;
}

/**
 * Activation = the user got real value: 3 successful calls across at least 2
 * different tools, or a finished invoice. This is the event the free tier is
 * designed to reach quickly, and the moment a trial offer converts best.
 */
export function maybeActivate(db: DB, accountId: string, ts = accountNow(getAccount(db, accountId)!).toISOString()) {
  if (hasFunnelEvent(db, accountId, "activated")) return;
  const row = db
    .prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT tool) AS t FROM usage_events WHERE account_id = ? AND outcome = 'ok'")
    .get(accountId) as { n: number; t: number };
  const invoices = db.prepare("SELECT COUNT(*) AS n FROM invoices WHERE account_id = ?").get(accountId) as { n: number };
  if ((row.n >= 3 && row.t >= 2) || invoices.n > 0) trackFunnel(db, accountId, "activated", undefined, ts);
}
