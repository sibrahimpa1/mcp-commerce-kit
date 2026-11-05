import { describe, expect, it } from "vitest";
import { DEFAULT_BASELINE, DEFAULT_LEVERS, project } from "../src/gtm/simulator.js";

const base = project(DEFAULT_LEVERS);
const at = (over: Partial<typeof DEFAULT_LEVERS>) => project({ ...DEFAULT_LEVERS, ...over }).summary;

describe("pricing simulator", () => {
  it("reproduces the calibrated baseline when nothing changes", () => {
    expect(base.summary.activation).toBeCloseTo(DEFAULT_BASELINE.activation, 6);
    expect(base.summary.trialToPaid).toBeCloseTo(DEFAULT_BASELINE.trialToPaid, 6);
    expect(base.months).toHaveLength(12);
  });
  it("a higher price converts fewer accounts but raises ARPA", () => {
    const hi = at({ proPrice: 49 });
    expect(hi.month12Paying).toBeLessThan(base.summary.month12Paying);
    expect(hi.arpaCents).toBeGreaterThan(base.summary.arpaCents);
  });
  it("a bigger free quota lifts activation but lowers paywall pressure", () => {
    const big = at({ freeQuota: 500 });
    expect(big.activation).toBeGreaterThan(base.summary.activation);
    const none = at({ freeQuota: 0 });
    expect(none.activation).toBe(0);
  });
  it("removing the trial costs conversions", () => {
    expect(at({ trialDays: 0 }).month12Paying).toBeLessThan(base.summary.month12Paying);
  });
  it("more partner-sourced installs convert better but cost partner payouts", () => {
    const p = at({ partnerShare: 0.5 });
    expect(p.month12Paying).toBeGreaterThan(base.summary.month12Paying);
    expect(p.partnerCost12mCents).toBeGreaterThan(base.summary.partnerCost12mCents);
  });
});
