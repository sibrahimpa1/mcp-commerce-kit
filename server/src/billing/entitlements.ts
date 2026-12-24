import { createHmac, timingSafeEqual } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { PLANS, TRIAL_DAYS, cheapestPlanWith, type Feature, type PlanId } from "./plans.js";
import { callsThisMonth, effectivePlan, hasFunnelEvent, trackFunnel, type Account } from "../accounts.js";
import { nowIso, type DB } from "../db.js";
import { fmtAud } from "../domain/gst.js";

export type Decision =
  | { allowed: true; plan: PlanId; used: number; overage: boolean }
  | { allowed: false; plan: PlanId; used: number; reason: "feature" | "quota"; requiredPlan: PlanId; trialAvailable: boolean };

/** Pure entitlement decision: no I/O, so it is trivially unit-testable. */
export function decide(acct: Account, feature: Feature, used: number, trialUsed: boolean, now = new Date()): Decision {
  const planId = effectivePlan(acct, now);
  const plan = PLANS[planId];
  const trialAvailable = !trialUsed && planId === "free";
  if (!plan.features.includes(feature)) {
    return { allowed: false, plan: planId, used, reason: "feature", requiredPlan: cheapestPlanWith(feature).id, trialAvailable };
  }
  if (plan.hardCap && used >= plan.includedCalls) {
    return { allowed: false, plan: planId, used, reason: "quota", requiredPlan: "pro", trialAvailable };
  }
  return { allowed: true, plan: planId, used, overage: used >= plan.includedCalls };
}

/** One-click upgrade link: identifies the account without a second login. Valid 24h. */
export function signUpgradeLink(secret: string, accountId: string, plan: PlanId, ttlSeconds = 86_400): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${accountId}.${plan}.${exp}`;
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyUpgradeLink(secret: string, token: string): { accountId: string; plan: PlanId } | null {
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [accountId, plan, exp, sig] = parts;
  const expected = createHmac("sha256", secret).update(`${accountId}.${plan}.${exp}`).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (Number(exp) < Date.now() / 1000) return null;
  if (!(plan in PLANS)) return null;
  return { accountId, plan: plan as PlanId };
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
  bas_estimate: "BAS estimates",
  abn_bulk: "Bulk ABN checks",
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
  const why =
    d.reason === "quota"
      ? `You've used all ${PLANS[d.plan].includedCalls} free tool calls this month.`
      : `${FEATURE_LABEL[feature]} is part of the ${target.name} plan.`;
  const offer = d.trialAvailable
    ? `Start a free ${TRIAL_DAYS}-day ${PLANS.pro.name} trial right now with the \`start_trial\` tool (no card needed), or subscribe to ${target.name} for ${fmtAud(target.monthlyCents)}/month incl. GST: ${link}`
    : `Upgrade to ${target.name} for ${fmtAud(target.monthlyCents)}/month incl. GST: ${link}`;
  trackFunnel(ctx.db, ctx.account.id, "upgrade_prompt", { feature, reason: d.reason }, nowIso());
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
  const { db, account } = ctx;
  const ts = nowIso();
  // Decide and count in one transaction, before the tool runs: two calls that arrive
  // together can't both take the last free one.
  const claim = db.transaction((): { denied: Extract<Decision, { allowed: false }> } | { eventId: number } => {
    const d = decide(account, feature, callsThisMonth(db, account.id), hasFunnelEvent(db, account.id, "trial_started"));
    if (!d.allowed) {
      db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, created_at) VALUES (?, ?, ?, 0, ?)").run(
        account.id, tool, d.reason === "quota" ? "quota" : "gated", ts,
      );
      return { denied: d };
    }
    const billable = PLANS[d.plan].monthlyCents > 0 ? 1 : 0;
    // reported = 2 keeps a call that is still running out of the billing batches.
    const row = db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, reported, created_at) VALUES (?, ?, 'ok', ?, 2, ?)").run(account.id, tool, billable, ts);
    return { eventId: Number(row.lastInsertRowid) };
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
  trackFunnel(db, account.id, "first_call", { tool }, ts);
  maybeActivate(db, account.id, ts);
  return result;
}

/**
 * Activation = the user got real value: 3 successful calls across at least 2
 * different tools, or a finished invoice. This is the event the free tier is
 * designed to reach quickly, and the moment a trial offer converts best.
 */
export function maybeActivate(db: DB, accountId: string, ts = nowIso()) {
  if (hasFunnelEvent(db, accountId, "activated")) return;
  const row = db
    .prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT tool) AS t FROM usage_events WHERE account_id = ? AND outcome = 'ok'")
    .get(accountId) as { n: number; t: number };
  const invoices = db.prepare("SELECT COUNT(*) AS n FROM invoices WHERE account_id = ?").get(accountId) as { n: number };
  if ((row.n >= 3 && row.t >= 2) || invoices.n > 0) trackFunnel(db, accountId, "activated", undefined, ts);
}
