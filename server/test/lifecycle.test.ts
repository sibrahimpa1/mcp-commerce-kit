import { describe, expect, it } from "vitest";
import { addMonths, usageWindow, type Account } from "../src/accounts.js";
import { decide, resolveAccess, type Rule } from "../src/billing/entitlements.js";
import { forecast, previewChange, run, type Env } from "../src/billing/lifecycle.js";

const DAY = 86_400_000;
const env: Env = { usage: () => 0, rate: 1 };
const acct = (over: Partial<Account> = {}): Account => ({
  id: "acct_t", email: "t@x.example", business_name: null, region: "AU", channel: "marketplace", partner_id: null, plan: "pro", status: "active",
  trial_ends_at: null, period_start: "2026-01-31T09:00:00.000Z", period_end: "2026-02-28T09:00:00.000Z", anchor_day: 31, grace_ends_at: null,
  stripe_customer_id: "cus", stripe_subscription_id: "sub", ended_subscription_id: null, stripe_event_at: null, synthetic: 0, created_at: "2026-01-31T09:00:00.000Z",
  version: 1, cancel_at_period_end: 0, pending_plan: null, card: "ok", dunning_attempt: 0, balance_cents: 0, test_clock: null, clock_snapshot: null, ...over,
} as Account);
const rule = (over: Partial<Rule>): Rule => ({ id: "r", account_id: "acct_t", kind: "feature", feature: null, plan: null, amount: null, reason: "x", starts_at: "2026-01-01T00:00:00.000Z", ends_at: null, revoked_at: null, created_at: "2026-01-01T00:00:00.000Z", ...over });

describe("periods", () => {
  it("keeps the 31st as anchor through short months", () => {
    const starts = run(acct(), new Date("2026-05-31T09:00:00Z"), env).map((s) => s.at.slice(0, 10));
    expect(starts).toEqual(["2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]);
  });
  it("adds months across a year end and into a leap February", () => {
    expect(addMonths(new Date("2027-12-31T00:00:00Z"), 2, 31).toISOString().slice(0, 10)).toBe("2028-02-29");
  });
  it("rolls the allowance window over even when the renewal notice is late", () => {
    const w = usageWindow(acct(), new Date("2026-03-10T00:00:00Z"));
    expect([w.start, w.end].map((d) => d.toISOString().slice(0, 10))).toEqual(["2026-02-28", "2026-03-31"]);
  });
});

describe("renewal", () => {
  it("bills the plan plus the overage of the period that ended, then takes account credit off", () => {
    const [s] = run(acct({ balance_cents: 1000 }), new Date("2026-02-28T09:00:00Z"), { usage: () => 2000, rate: 1 });
    const plan = s.invoice!.lines[0].cents, over = s.invoice!.lines[1].cents;
    expect(over).toBeGreaterThan(0);
    expect(s.invoice!.totalCents).toBe(plan + over - 1000);
    expect(s.account.balance_cents).toBe(0);
  });
  it("keeps the credit that is left over", () => {
    const [s] = run(acct({ balance_cents: 100_000 }), new Date("2026-02-28T09:00:00Z"), env);
    expect(s.invoice!.totalCents).toBe(0);
    expect(s.account.balance_cents).toBe(100_000 - s.invoice!.lines[0].cents);
  });
  it("applies a waiting downgrade and a cancellation at the period end, not before", () => {
    const end = new Date("2026-02-28T09:00:00Z");
    expect(run(acct({ plan: "business", pending_plan: "pro" }), new Date(end.getTime() - 1), env)).toEqual([]);
    expect(run(acct({ plan: "business", pending_plan: "pro" }), end, env)[0]).toMatchObject({ type: "plan_changed", account: { plan: "pro", pending_plan: null } });
    expect(run(acct({ cancel_at_period_end: 1 }), end, env)[0]).toMatchObject({ type: "canceled", account: { plan: "free", status: "canceled", stripe_subscription_id: null, ended_subscription_id: "sub" } });
  });
});

describe("failed payment", () => {
  it("retries after 1, 3 and 5 days and ends access after 7", () => {
    const steps = run(acct({ card: "declined" }), new Date("2026-04-01T00:00:00Z"), env);
    const t0 = Date.parse(steps[0].at);
    expect(steps.map((s) => [s.type, (Date.parse(s.at) - t0) / DAY])).toEqual([["payment_failed", 0], ["retry_failed", 1], ["retry_failed", 3], ["retry_failed", 5], ["access_ended", 7]]);
    expect(steps[0].invoice!.status).toBe("open");
  });
  it("keeps access in grace and settles the invoice when a retry goes through", () => {
    const failed = run(acct({ card: "declined" }), new Date("2026-03-01T10:00:00Z"), env).at(-1)!.account;
    expect(resolveAccess(failed, [], new Date("2026-03-02T00:00:00Z"))).toMatchObject({ plan: "pro", basis: "grace" });
    const [s] = run({ ...failed, card: "ok" }, new Date("2026-03-04T00:00:00Z"), env);
    expect(s).toMatchObject({ type: "recovered", settlesOpen: true, account: { status: "active", dunning_attempt: 0 } });
  });
});

describe("plan change", () => {
  const start = "2026-04-01T00:00:00.000Z", end = "2026-05-01T00:00:00.000Z";
  const a = acct({ period_start: start, period_end: end, anchor_day: 1 });
  it("charges half the difference halfway through", () => {
    const p = previewChange(a, "business", new Date("2026-04-16T00:00:00Z"), 1);
    const full = p.nextInvoiceCents - run(a, new Date(end), env)[0].invoice!.totalCents;
    expect(p.when).toBe("now");
    expect(p.dueNowCents).toBe(Math.round(full / 2));
    expect(p.nextInvoiceAt).toBe(end);
  });
  it("lets a downgrade wait for the end of the paid period", () => {
    expect(previewChange({ ...a, plan: "business" }, "pro", new Date("2026-04-16T00:00:00Z"), 1)).toMatchObject({ when: "period_end", dueNowCents: 0, effectiveAt: end });
  });
});

describe("rules", () => {
  const now = new Date("2026-02-10T00:00:00Z");
  const free = acct({ plan: "free", status: "free", period_end: null });
  it("puts a block above a grant above the plan", () => {
    const grant = rule({ id: "g", feature: "abn_bulk" }), block = rule({ id: "b", kind: "block", feature: "abn_bulk" });
    expect(decide(acct(), "abn_bulk", 0, true, now, []).allowed).toBe(false);
    expect(decide(acct(), "abn_bulk", 0, true, now, [grant]).allowed).toBe(true);
    expect(decide(acct(), "abn_bulk", 0, true, now, [grant, block])).toMatchObject({ allowed: false, reason: "blocked" });
  });
  it("stops at the end date and when revoked", () => {
    const g = rule({ feature: "abn_bulk", ends_at: "2026-02-11T00:00:00.000Z" });
    expect(decide(acct(), "abn_bulk", 0, true, new Date("2026-02-10T23:59:59Z"), [g]).allowed).toBe(true);
    expect(decide(acct(), "abn_bulk", 0, true, new Date("2026-02-11T00:00:00Z"), [g]).allowed).toBe(false);
    expect(decide(acct(), "abn_bulk", 0, true, now, [{ ...g, revoked_at: "2026-02-01T00:00:00.000Z" }]).allowed).toBe(false);
  });
  it("spends the credit that expires first, and never bills it", () => {
    const rules = [rule({ id: "late", kind: "calls", amount: 10 }), rule({ id: "soon", kind: "calls", amount: 10, ends_at: "2026-02-20T00:00:00.000Z" })];
    expect(decide(free, "gst_calculator", 50, true, now, rules)).toMatchObject({ allowed: true, paidBy: "credit", ruleId: "soon", billable: false });
    expect(decide(free, "gst_calculator", 50, true, now, rules.map((r) => ({ ...r, used: 10 })))).toMatchObject({ allowed: false, reason: "quota" });
  });
  it("gives a free plan upgrade without ever billing its calls", () => {
    const comp = rule({ kind: "plan", plan: "pro" });
    expect(decide(free, "invoice_finalize", 60, true, now, [comp])).toMatchObject({ allowed: true, paidBy: "comp", billable: false });
    expect(decide(free, "invoice_finalize", 1000, true, now, [comp])).toMatchObject({ allowed: false, reason: "quota" });
  });
});

it("stops a trial at its allowance, because nobody has agreed to pay for more", () => {
  const trial = acct({ status: "trialing", trial_ends_at: "2026-02-20T00:00:00.000Z", period_end: null });
  const now = new Date("2026-02-10T00:00:00Z"), { included } = resolveAccess(trial, [], now);
  expect(decide(trial, "gst_calculator", included - 1, true, now)).toMatchObject({ allowed: true, billable: false });
  expect(decide(trial, "gst_calculator", included, true, now)).toMatchObject({ allowed: false, reason: "quota" });
});

describe("forecast", () => {
  it("cuts access where a grant ends and where grace runs out", () => {
    const now = new Date("2026-02-20T00:00:00Z");
    const { segments } = forecast(acct({ card: "declined" }), [rule({ feature: "abn_bulk", ends_at: "2026-02-25T00:00:00.000Z" })], now, new Date("2026-04-01T00:00:00Z"), env);
    const at = (d: string) => segments.filter((s) => s.from <= d).at(-1)!;
    expect(at("2026-02-24").access.features.abn_bulk.allowed).toBe(true);
    expect(at("2026-02-26").access.features.abn_bulk.allowed).toBe(false);
    expect(at("2026-03-03").access).toMatchObject({ plan: "pro", basis: "grace" });
    expect(at("2026-03-20").access.plan).toBe("free");
    segments.slice(1).forEach((s, i) => expect(s.from).toBe(segments[i].to));
  });
});
