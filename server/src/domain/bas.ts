import { dollarsToCents, extractGst } from "./gst.js";

export interface BasTransaction {
  kind: "sale" | "purchase";
  /** GST-inclusive amount in dollars. */
  amount: number;
  category?: "taxable" | "gst_free" | "export" | "input_taxed" | "capital";
}

export interface BasEstimate {
  G1_totalSalesCents: number;
  G2_exportsCents: number;
  G3_otherGstFreeCents: number;
  G10_capitalPurchasesCents: number;
  G11_nonCapitalPurchasesCents: number;
  "1A_gstOnSalesCents": number;
  "1B_gstOnPurchasesCents": number;
  netGstCents: number;
  position: "payable" | "refund";
}

/**
 * Quarterly BAS GST estimate (simpler-BAS style labels). This is an estimate
 * for planning, not lodgement advice.
 */
export function estimateBas(txns: BasTransaction[]): BasEstimate {
  let G1 = 0, G2 = 0, G3 = 0, G10 = 0, G11 = 0, A1 = 0, B1 = 0;
  for (const t of txns) {
    const cents = dollarsToCents(t.amount);
    const cat = t.category ?? "taxable";
    if (t.kind === "sale") {
      G1 += cents;
      if (cat === "export") G2 += cents;
      else if (cat === "gst_free" || cat === "input_taxed") G3 += cents;
      else A1 += extractGst(cents).gstCents;
    } else {
      if (cat === "capital") G10 += cents;
      else G11 += cents;
      if (cat === "taxable" || cat === "capital") B1 += extractGst(cents).gstCents;
    }
  }
  const net = A1 - B1;
  return {
    G1_totalSalesCents: G1,
    G2_exportsCents: G2,
    G3_otherGstFreeCents: G3,
    G10_capitalPurchasesCents: G10,
    G11_nonCapitalPurchasesCents: G11,
    "1A_gstOnSalesCents": A1,
    "1B_gstOnPurchasesCents": B1,
    netGstCents: Math.abs(net),
    position: net >= 0 ? "payable" : "refund",
  };
}
