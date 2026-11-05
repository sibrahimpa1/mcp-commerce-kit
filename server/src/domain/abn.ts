/**
 * Australian Business Number (ABN) checks.
 *
 * The checksum is the public algorithm the ABR documents: subtract 1 from the
 * first digit, multiply each digit by its weight, and the sum must divide by 89.
 * The "register" below is SYNTHETIC: fictional businesses with checksum-valid
 * numbers, standing in for an ABN Lookup API call so the demo runs offline.
 */
const WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];

export function normaliseAbn(input: string): string {
  return input.replace(/[\s-]/g, "");
}

export function isValidAbnChecksum(input: string): boolean {
  const abn = normaliseAbn(input);
  if (!/^\d{11}$/.test(abn) || abn[0] === "0") return false;
  const digits = abn.split("").map(Number);
  digits[0] -= 1;
  const sum = digits.reduce((acc, d, i) => acc + d * WEIGHTS[i], 0);
  return sum % 89 === 0;
}

export function formatAbn(input: string): string {
  const abn = normaliseAbn(input);
  return `${abn.slice(0, 2)} ${abn.slice(2, 5)} ${abn.slice(5, 8)} ${abn.slice(8, 11)}`;
}

/** Find the two leading check digits that make a 9-digit body a valid ABN. */
export function makeAbn(body9: string): string {
  for (let prefix = 10; prefix <= 99; prefix++) {
    const candidate = `${prefix}${body9}`;
    if (isValidAbnChecksum(candidate)) return candidate;
  }
  throw new Error(`no valid ABN prefix for ${body9}`);
}

export interface AbnRecord {
  abn: string;
  entityName: string;
  entityType: "Company" | "Sole Trader" | "Partnership" | "Trust";
  state: "NSW" | "VIC" | "QLD" | "WA" | "SA" | "TAS" | "ACT" | "NT";
  postcode: string;
  status: "Active" | "Cancelled";
  gstRegistered: boolean;
  gstFrom?: string;
}

const SYNTHETIC: Omit<AbnRecord, "abn">[] = [
  { entityName: "Saltbush Coffee Roasters Pty Ltd", entityType: "Company", state: "NSW", postcode: "2042", status: "Active", gstRegistered: true, gstFrom: "2019-07-01" },
  { entityName: "Jacaranda Joinery", entityType: "Sole Trader", state: "QLD", postcode: "4101", status: "Active", gstRegistered: true, gstFrom: "2021-02-15" },
  { entityName: "Harbourside Physio Partners", entityType: "Partnership", state: "NSW", postcode: "2000", status: "Active", gstRegistered: false },
  { entityName: "Red Gum Electrical Services Pty Ltd", entityType: "Company", state: "VIC", postcode: "3056", status: "Active", gstRegistered: true, gstFrom: "2016-10-01" },
  { entityName: "Bluewren Bookkeeping", entityType: "Sole Trader", state: "SA", postcode: "5006", status: "Active", gstRegistered: true, gstFrom: "2022-07-01" },
  { entityName: "Kelp & Co Surf Supplies", entityType: "Trust", state: "WA", postcode: "6160", status: "Cancelled", gstRegistered: false },
  { entityName: "Ironbark Landscaping Pty Ltd", entityType: "Company", state: "ACT", postcode: "2612", status: "Active", gstRegistered: true, gstFrom: "2018-01-01" },
  { entityName: "Top End Tours", entityType: "Sole Trader", state: "NT", postcode: "0800", status: "Active", gstRegistered: true, gstFrom: "2023-03-01" },
];

const BODIES = ["004085616", "123456782", "290015471", "518377409", "655120934", "771402316", "830945112", "947210658"];

export const SYNTHETIC_REGISTER: AbnRecord[] = SYNTHETIC.map((r, i) => ({ ...r, abn: makeAbn(BODIES[i]) }));

export type AbnLookup =
  | { valid: false; reason: string }
  | { valid: true; found: false; abn: string; formatted: string }
  | { valid: true; found: true; abn: string; formatted: string; record: AbnRecord };

export function lookupAbn(input: string): AbnLookup {
  const abn = normaliseAbn(input);
  if (!/^\d{11}$/.test(abn)) return { valid: false, reason: "An ABN has exactly 11 digits." };
  if (!isValidAbnChecksum(abn)) return { valid: false, reason: "Checksum failed: this is not a valid ABN (likely a typo)." };
  const record = SYNTHETIC_REGISTER.find((r) => r.abn === abn);
  return record
    ? { valid: true, found: true, abn, formatted: formatAbn(abn), record }
    : { valid: true, found: false, abn, formatted: formatAbn(abn) };
}
