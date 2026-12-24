import { describe, expect, it } from "vitest";
import { CURRENT_BOOK, bill, breakEven, replayAccounts, summarise, type ReplayInput, type UsageRow } from "../src/gtm/replay.js";

const base: ReplayInput = { ...CURRENT_BOOK, elasticity: 0.8, policy: "all", capPct: 10 };
const rows: UsageRow[] = [
  { id: "light", email: "a", business: null, plan: "pro", calls: 10 },
  { id: "heavy", email: "b", business: null, plan: "pro", calls: CURRENT_BOOK.proIncluded + 4000 },
  { id: "big", email: "c", business: null, plan: "business", calls: 100 },
];

describe("price change replay", () => {
  it("changes nothing when nothing changes", () => {
    expect(summarise(replayAccounts(rows, base))).toMatchObject({ up: 0, down: 0, same: 3, changeCents: 0, atRiskCents: 0, breakEven: null });
  });
  it("moves only the accounts a change touches", () => {
    const out = replayAccounts(rows, { ...base, proOverage: CURRENT_BOOK.proOverage * 2 });
    expect(out.map((r) => r.newCents > r.nowCents)).toEqual([false, true, false]);
    expect(out[1].newCents - out[1].nowCents).toBe(bill("pro", rows[1].calls, CURRENT_BOOK).overage);
  });
  it("caps and protects existing customers", () => {
    const up = { ...base, proPrice: CURRENT_BOOK.proPrice * 2 };
    const capped = replayAccounts(rows, { ...up, policy: "cap", capPct: 10 })[0];
    expect(capped.newCents).toBe(Math.round(capped.nowCents * 1.1));
    expect(summarise(replayAccounts(rows, { ...up, policy: "keep" })).up).toBe(0);
  });
  it("still passes a price cut on under every policy", () => {
    for (const policy of ["all", "cap", "keep"] as const) expect(replayAccounts(rows, { ...base, proPrice: CURRENT_BOOK.proPrice / 2, policy })[0].newCents).toBeLessThan(bill("pro", 10, CURRENT_BOOK).total);
  });
  it("finds the elasticity at which the gain is gone", () => {
    const only = [rows[0], rows[2]];
    // Price x1.5 on every raised bill: revenue is flat when r * r^-e = 1, so e = 1.
    const out = replayAccounts(only, { ...base, proPrice: CURRENT_BOOK.proPrice * 1.5, businessPrice: CURRENT_BOOK.businessPrice * 1.5 });
    expect(breakEven(out)).toBeCloseTo(1, 3);
  });
  it("flags who would be better off on the other plan", () => {
    const out = replayAccounts([{ ...rows[1], calls: CURRENT_BOOK.businessIncluded }], base);
    expect(out[0].cheaperOn).toBe("business");
  });
  it("puts every account in exactly one bin", () => {
    const sum = summarise(replayAccounts(rows, { ...base, proPrice: 100, businessPrice: 1 }));
    expect(sum.bins.reduce((n, b) => n + b.n, 0)).toBe(rows.length);
  });
});
