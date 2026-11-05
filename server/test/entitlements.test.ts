import { describe, expect, it } from "vitest";
import { decide, signUpgradeLink, verifyUpgradeLink } from "../src/billing/entitlements.js";
import { effectivePlan, type Account } from "../src/accounts.js";

const base: Account = {
  id: "acct_1", email: "a@b.c", business_name: null, plan: "free", status: "free", region: "AU", channel: "marketplace",
  partner_id: null, stripe_customer_id: null, stripe_subscription_id: null, trial_ends_at: null,
  period_start: new Date().toISOString(), synthetic: 0, created_at: new Date().toISOString(),
};

describe("entitlements", () => {
  it("lets the free plan use free features under the cap", () => {
    expect(decide(base, "gst_calculator", 10, false)).toMatchObject({ allowed: true, plan: "free" });
  });
  it("gates paid features with the cheapest plan that has them, and offers a trial", () => {
    expect(decide(base, "bas_estimate", 0, false)).toMatchObject({ allowed: false, reason: "feature", requiredPlan: "pro", trialAvailable: true });
    expect(decide(base, "abn_bulk", 0, false)).toMatchObject({ allowed: false, requiredPlan: "business" });
  });
  it("hard-caps the free plan and stops offering a trial once used", () => {
    expect(decide(base, "gst_calculator", 50, true)).toMatchObject({ allowed: false, reason: "quota", trialAvailable: false });
  });
  it("paid plans go into overage instead of being blocked", () => {
    const pro = { ...base, plan: "pro" as const, status: "active" as const };
    expect(decide(pro, "bas_estimate", 1500, false)).toMatchObject({ allowed: true, overage: true });
  });
  it("trial grants Pro until it ends", () => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const past = new Date(Date.now() - 1000).toISOString();
    expect(effectivePlan({ ...base, status: "trialing", trial_ends_at: future })).toBe("pro");
    expect(effectivePlan({ ...base, status: "trialing", trial_ends_at: past })).toBe("free");
  });
  it("keeps the paid plan during a 7-day past-due grace period", () => {
    const recent = { ...base, plan: "pro" as const, status: "past_due" as const, period_start: new Date().toISOString() };
    const old = { ...recent, period_start: new Date(Date.now() - 10 * 86_400_000).toISOString() };
    expect(effectivePlan(recent)).toBe("pro");
    expect(effectivePlan(old)).toBe("free");
  });
});

describe("upgrade links", () => {
  it("round-trips and rejects tampering or expiry", () => {
    const t = signUpgradeLink("s3cret", "acct_1", "pro");
    expect(verifyUpgradeLink("s3cret", t)).toEqual({ accountId: "acct_1", plan: "pro" });
    expect(verifyUpgradeLink("other", t)).toBeNull();
    expect(verifyUpgradeLink("s3cret", t.replace("pro", "business"))).toBeNull();
    expect(verifyUpgradeLink("s3cret", signUpgradeLink("s3cret", "acct_1", "pro", -10))).toBeNull();
  });
});
