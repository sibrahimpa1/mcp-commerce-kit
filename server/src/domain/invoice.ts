import { lookupAbn, formatAbn } from "./abn.js";
import { priceLine, totals, type LineInput, type LineResult } from "./gst.js";

export interface InvoiceInput {
  seller: { name: string; abn: string; email?: string };
  buyer: { name: string; abn?: string; email?: string };
  issueDate?: string;
  dueInDays?: number;
  lines: LineInput[];
  notes?: string;
}

export interface Invoice {
  title: "Tax invoice" | "Invoice";
  number: string;
  issueDate: string;
  dueDate: string;
  seller: { name: string; abn: string; abnFormatted: string; gstRegistered: boolean | null; email?: string };
  buyer: { name: string; abn?: string; email?: string };
  lines: LineResult[];
  totals: ReturnType<typeof totals>;
  notes?: string;
  /** ATO tax-invoice checks that failed or need attention. */
  compliance: { ok: boolean; issues: string[] };
  watermark?: string;
}

const addDays = (iso: string, days: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const ZONE: Record<string, string> = { AU: "Australia/Sydney", NZ: "Pacific/Auckland", GB: "Europe/London" };
/** Today where the seller is. In Sydney a morning is still yesterday in UTC. */
export const localDate = (region: string, at = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone: ZONE[region] ?? ZONE.AU, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};

/**
 * Build an invoice and check it against the ATO's tax-invoice requirements:
 * the words "Tax invoice", the seller's identity and ABN, the issue date, a
 * description of each item, the GST amount, and the buyer's identity or ABN
 * when the total is A$1,000 or more.
 */
export function buildInvoice(input: InvoiceInput, number: string): Invoice {
  const issueDate = input.issueDate ?? localDate("AU");
  const lines = input.lines.map(priceLine);
  const t = totals(lines);
  const issues: string[] = [];

  const sellerAbn = lookupAbn(input.seller.abn);
  let gstRegistered: boolean | null = null;
  if (!input.seller.name.trim()) issues.push("Seller name is missing.");
  if (!sellerAbn.valid) issues.push(`Seller ABN is invalid: ${sellerAbn.reason}`);
  else if (sellerAbn.found) {
    gstRegistered = sellerAbn.record.gstRegistered;
    if (sellerAbn.record.status !== "Active") issues.push("Seller ABN is cancelled on the register.");
  }
  if (gstRegistered === false && t.gstCents > 0) {
    issues.push("Seller is not registered for GST, so it must not charge GST or issue a tax invoice.");
  }
  if (t.inclusiveCents >= 100_000 && !input.buyer.abn && !input.buyer.name.trim()) {
    issues.push("Sales of A$1,000 or more must show the buyer's identity or ABN.");
  }
  if (input.buyer.abn) {
    const b = lookupAbn(input.buyer.abn);
    if (!b.valid) issues.push(`Buyer ABN is invalid: ${b.reason}`);
  }
  lines.forEach((l, i) => {
    if (!l.description.trim()) issues.push(`Line ${i + 1} needs a description.`);
  });

  return {
    title: gstRegistered === false ? "Invoice" : "Tax invoice",
    number,
    issueDate,
    dueDate: addDays(issueDate, input.dueInDays ?? 14),
    seller: {
      name: input.seller.name,
      abn: sellerAbn.valid ? sellerAbn.abn : input.seller.abn,
      abnFormatted: sellerAbn.valid ? formatAbn(sellerAbn.abn) : input.seller.abn,
      gstRegistered,
      email: input.seller.email,
    },
    buyer: input.buyer,
    lines,
    totals: t,
    notes: input.notes,
    compliance: { ok: issues.length === 0, issues },
  };
}
