import { loadConfig } from "../config.js";
import { openDb } from "../db.js";
import { seed } from "./seed.js";

// Re-create the synthetic GTM history (live accounts are kept).
const db = openDb(loadConfig().databasePath);
db.exec(`
  DELETE FROM partner_ledger WHERE account_id IN (SELECT id FROM accounts WHERE synthetic = 1);
  DELETE FROM revenue_months WHERE account_id IN (SELECT id FROM accounts WHERE synthetic = 1);
  DELETE FROM funnel_events WHERE account_id IN (SELECT id FROM accounts WHERE synthetic = 1);
  DELETE FROM accounts WHERE synthetic = 1;
  DELETE FROM partners WHERE synthetic = 1;
`);
console.log(seed(db));
