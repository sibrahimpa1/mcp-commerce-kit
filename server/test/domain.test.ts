import { describe, expect, it } from "vitest";
import { isValidAbnChecksum, lookupAbn, makeAbn, SYNTHETIC_REGISTER } from "../src/domain/abn.js";
import { addGst, extractGst, priceLine } from "../src/domain/gst.js";
import { buildInvoice } from "../src/domain/invoice.js";
import { estimateBas } from "../src/domain/bas.js";

describe("ABN", () => {
  it("accepts the ATO's published example ABN and rejects a typo", () => {
    expect(isValidAbnChecksum("51 824 753 556")).toBe(true);
    expect(isValidAbnChecksum("51 824 753 557")).toBe(false);
    expect(isValidAbnChecksum("1234")).toBe(false);
  });
  it("generates checksum-valid synthetic ABNs", () => {
    expect(isValidAbnChecksum(makeAbn("123456782"))).toBe(true);
    for (const r of SYNTHETIC_REGISTER) expect(isValidAbnChecksum(r.abn)).toBe(true);
  });
  it("looks up register details", () => {
    const r = lookupAbn(SYNTHETIC_REGISTER[0].abn);
    expect(r.valid && r.found && r.record.entityName).toContain("Saltbush");
    expect(lookupAbn("51824753556")).toMatchObject({ valid: true, found: false });
  });
});

describe("GST", () => {
  it("adds and extracts 10% GST in cents", () => {
    expect(addGst(10000)).toEqual({ exclusiveCents: 10000, gstCents: 1000, inclusiveCents: 11000 });
    expect(extractGst(11000)).toEqual({ exclusiveCents: 10000, gstCents: 1000, inclusiveCents: 11000 });
    expect(extractGst(999).gstCents).toBe(91); // 999/11 = 90.8 → 91
  });
  it("handles GST-free and GST-inclusive lines", () => {
    expect(priceLine({ description: "Bread", quantity: 3, unitPrice: 4.5, gstFree: true })).toMatchObject({ gstCents: 0, inclusiveCents: 1350 });
    expect(priceLine({ description: "Coffee", quantity: 2, unitPrice: 5.5, priceIncludesGst: true })).toMatchObject({ gstCents: 100, exclusiveCents: 1000 });
  });
});

describe("tax invoice", () => {
  const seller = { name: "Saltbush Coffee Roasters Pty Ltd", abn: SYNTHETIC_REGISTER[0].abn };
  it("passes ATO checks for a registered seller", () => {
    const inv = buildInvoice({ seller, buyer: { name: "Harbour Cafe" }, lines: [{ description: "Beans 1kg", quantity: 10, unitPrice: 42 }] }, "T-1");
    expect(inv.title).toBe("Tax invoice");
    expect(inv.totals.inclusiveCents).toBe(46200);
    expect(inv.compliance.ok).toBe(true);
  });
  it("flags GST charged by a seller who isn't registered", () => {
    const notRegistered = SYNTHETIC_REGISTER.find((r) => !r.gstRegistered && r.status === "Active")!;
    const inv = buildInvoice({ seller: { name: notRegistered.entityName, abn: notRegistered.abn }, buyer: { name: "X" }, lines: [{ description: "Physio", quantity: 1, unitPrice: 90 }] }, "T-2");
    expect(inv.title).toBe("Invoice");
    expect(inv.compliance.issues.join(" ")).toMatch(/not registered for GST/);
  });
  it("flags an invalid seller ABN", () => {
    const inv = buildInvoice({ seller: { name: "X", abn: "12 345 678 901" }, buyer: { name: "Y" }, lines: [{ description: "A", quantity: 1, unitPrice: 1 }] }, "T-3");
    expect(inv.compliance.ok).toBe(false);
  });
});

describe("BAS estimate", () => {
  it("nets GST on sales against credits", () => {
    const e = estimateBas([
      { kind: "sale", amount: 11000 },
      { kind: "sale", amount: 500, category: "gst_free" },
      { kind: "purchase", amount: 3300 },
      { kind: "purchase", amount: 2200, category: "capital" },
    ]);
    expect(e["1A_gstOnSalesCents"]).toBe(100000);
    expect(e["1B_gstOnPurchasesCents"]).toBe(50000);
    expect(e.netGstCents).toBe(50000);
    expect(e.position).toBe("payable");
    expect(e.G3_otherGstFreeCents).toBe(50000);
  });
});
