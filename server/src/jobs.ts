import type { Config } from "./config.js";
import { prune, type DB } from "./db.js";
import { flushUsage, type BillingProvider } from "./billing/stripe.js";
import { foldOldUsage } from "./billing/metering.js";
import { advanceDue } from "./billing/subscriptions.js";
import { pruneRequests } from "./console/requests.js";

/** The work of one minute: let due subscription steps happen, drop old records, send usage. */
export function runJobs(cfg: Config, db: DB, billing: BillingProvider): Promise<unknown> {
  for (const [name, job] of [["lifecycle", () => advanceDue(db, cfg.demoBilling)], ["prune", () => { prune(db); pruneRequests(db); foldOldUsage(db); }]] as const) {
    try { job(); } catch (e) { console.error(`[${name}]`, (e as Error).message); }
  }
  return flushUsage(db, billing).catch((e) => console.error("[usage] flush failed:", e.message));
}
