import { priceLine, type LineResult } from "../../src/domain/gst.js";

/**
 * A number as people type it: "1,200", "1 200.50", "$42", "3,2". A comma
 * followed by exactly three digits groups thousands, otherwise it is a decimal
 * comma. Returns null when it isn't a number, so a typo never becomes 0.
 */
export function parseAmount(text: string): number | null {
  const s = text.replace(/^A(?=\$)/, "").replace(/[\s$]/g, "");
  const n = /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(s) ? s.replaceAll(",", "") : /^\d*,\d+$/.test(s) ? s.replace(",", ".") : s;
  return /^(\d+\.?\d*|\.\d+)$/.test(n) ? Number(n) : null;
}

/** What a unit price field shows: at least two decimals, and never fewer than the price has. */
export const unitText = (dollars: number) => dollars.toFixed(Math.min(6, Math.max(2, (String(dollars).split(".")[1] ?? "").length)));

/** The line with a new quantity or price, worked out by the server's own code. */
export const reprice = (l: LineResult, change: { quantity?: number; unitPrice?: number }, priceIncludesGst: boolean): LineResult =>
  priceLine({ description: l.description, quantity: change.quantity ?? l.quantity, unitPrice: change.unitPrice ?? l.unitPrice, gstFree: l.gstFree, priceIncludesGst });
