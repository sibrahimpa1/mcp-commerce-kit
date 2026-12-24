/**
 * GST maths for Australia (10%). All amounts are integer cents, so nothing
 * drifts through floating point. Rounding follows the ATO convention of
 * rounding to the nearest cent per line.
 */
export const GST_RATE = 0.1;

/** To the nearest cent, half up, as written: 1.005 is stored as 1.00499…, which would round down. */
export const roundCents = (cents: number) => Math.round(Number(cents.toPrecision(15)));
export const dollarsToCents = (d: number) => roundCents(d * 100);
export const centsToDollars = (c: number) => Math.round(c) / 100;
/** "A$1,234.50": the explicit A$ keeps prices unambiguous once the product sells outside Australia. */
export const fmtAud = (cents: number) =>
  `${cents < 0 ? "-" : ""}A$${(Math.abs(cents) / 100).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export interface GstBreakdown {
  exclusiveCents: number;
  gstCents: number;
  inclusiveCents: number;
}

/** Price excludes GST: add 10%. */
export function addGst(exclusiveCents: number): GstBreakdown {
  const gstCents = Math.round(exclusiveCents * GST_RATE);
  return { exclusiveCents, gstCents, inclusiveCents: exclusiveCents + gstCents };
}

/** Price includes GST: the GST component is 1/11th. */
export function extractGst(inclusiveCents: number): GstBreakdown {
  const gstCents = Math.round(inclusiveCents / 11);
  return { exclusiveCents: inclusiveCents - gstCents, gstCents, inclusiveCents };
}

export interface LineInput {
  description: string;
  quantity: number;
  /** Unit price in dollars. */
  unitPrice: number;
  /** Whether unitPrice already includes GST. */
  priceIncludesGst?: boolean;
  /** GST-free supply (e.g. basic food, some health and education). */
  gstFree?: boolean;
}

export interface LineResult extends GstBreakdown {
  description: string;
  quantity: number;
  /** As entered, in dollars; a unit can cost a fraction of a cent. */
  unitPrice: number;
  unitPriceCents: number;
  gstFree: boolean;
}

export function priceLine(line: LineInput): LineResult {
  const unitPriceCents = dollarsToCents(line.unitPrice);
  const gross = roundCents(line.unitPrice * line.quantity * 100);
  const gstFree = !!line.gstFree;
  const breakdown: GstBreakdown = gstFree
    ? { exclusiveCents: gross, gstCents: 0, inclusiveCents: gross }
    : line.priceIncludesGst
      ? extractGst(gross)
      : addGst(gross);
  return { description: line.description, quantity: line.quantity, unitPrice: line.unitPrice, unitPriceCents, gstFree, ...breakdown };
}

export function totals(lines: LineResult[]): GstBreakdown & { gstFreeCents: number } {
  return lines.reduce(
    (t, l) => ({
      exclusiveCents: t.exclusiveCents + l.exclusiveCents,
      gstCents: t.gstCents + l.gstCents,
      inclusiveCents: t.inclusiveCents + l.inclusiveCents,
      gstFreeCents: t.gstFreeCents + (l.gstFree ? l.inclusiveCents : 0),
    }),
    { exclusiveCents: 0, gstCents: 0, inclusiveCents: 0, gstFreeCents: 0 },
  );
}
