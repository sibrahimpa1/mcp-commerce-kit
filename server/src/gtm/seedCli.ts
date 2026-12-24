import { loadConfig } from "../config.js";
import { openDb } from "../db.js";
import { seed } from "./seed.js";

// Re-create the synthetic GTM history (live accounts are kept).
const db = openDb(loadConfig().databasePath);
const synthetic = "(SELECT id FROM accounts WHERE synthetic = 1)";
for (const t of ["entitlement_rules", "billing_invoices", "audit_log", "usage_daily", "usage_events", "request_log", "webhook_deliveries", "meter_batches", "demo_meter_events", "tokens", "auth_codes", "oauth_grants", "invoices", "checkout_sessions"]) {
  db.exec(`DELETE FROM ${t} WHERE account_id IN ${synthetic}`);
}
db.exec(`
  DELETE FROM partner_ledger WHERE account_id IN (SELECT id FROM accounts WHERE synthetic = 1);
  DELETE FROM revenue_months WHERE account_id IN (SELECT id FROM accounts WHERE synthetic = 1);
  DELETE FROM funnel_events WHERE account_id IN (SELECT id FROM accounts WHERE synthetic = 1);
  DELETE FROM accounts WHERE synthetic = 1;
  DELETE FROM partners WHERE synthetic = 1;
`);
console.log(seed(db));
