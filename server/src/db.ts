import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Thin wrapper over Node's built-in SQLite (node:sqlite, Node >= 22.13):
 * no native addon to compile, so Docker and CI need nothing extra.
 * Rows come back loosely typed; call sites cast to their row shape.
 */
type Row = any;
interface Stmt {
  get(...params: unknown[]): Row;
  all(...params: unknown[]): Row[];
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}
export class DB {
  constructor(private raw: DatabaseSync) {}
  prepare(sql: string): Stmt {
    return this.raw.prepare(sql) as StatementSync as unknown as Stmt;
  }
  exec(sql: string) {
    this.raw.exec(sql);
  }
  /** Wrap fn in BEGIN/COMMIT, rolling back on error (same shape as better-sqlite3). */
  transaction<A extends unknown[]>(fn: (...args: A) => void) {
    return (...args: A) => {
      this.raw.exec("BEGIN");
      try {
        fn(...args);
        this.raw.exec("COMMIT");
      } catch (e) {
        this.raw.exec("ROLLBACK");
        throw e;
      }
    };
  }
  close() {
    this.raw.close();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS partners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- reseller: buys at wholesale and bills the client itself
  -- referral: we bill the client at retail and pay the partner a revenue share
  model TEXT NOT NULL CHECK (model IN ('reseller','referral')),
  api_key_hash TEXT NOT NULL UNIQUE,
  white_label_name TEXT,
  wholesale_discount REAL NOT NULL DEFAULT 0.30,
  rev_share REAL NOT NULL DEFAULT 0.20,
  region TEXT NOT NULL DEFAULT 'AU',
  synthetic INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  business_name TEXT,
  plan TEXT NOT NULL DEFAULT 'free',
  -- free | trialing | active | past_due | canceled
  status TEXT NOT NULL DEFAULT 'free',
  region TEXT NOT NULL DEFAULT 'AU',
  -- marketplace (Claude directory / plugin), direct (website), partner (agency)
  channel TEXT NOT NULL DEFAULT 'marketplace',
  partner_id TEXT REFERENCES partners(id),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  trial_ends_at TEXT,
  period_start TEXT NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_email ON accounts(email) WHERE synthetic = 0;

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  -- cimd (Client ID Metadata Document) | dcr (RFC 7591, deprecated) | preregistered
  registration TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  client_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  tool TEXT NOT NULL,
  -- ok: served and counted | gated: plan does not include the feature | quota: free quota exhausted
  outcome TEXT NOT NULL,
  billable INTEGER NOT NULL DEFAULT 0,
  reported INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_account_time ON usage_events(account_id, created_at);

CREATE TABLE IF NOT EXISTS funnel_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS funnel_type ON funnel_events(type, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS funnel_once ON funnel_events(account_id, type)
  WHERE type IN ('installed','first_call','activated','trial_started','converted');

CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  number TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkout_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  plan TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  processed_at TEXT NOT NULL
);

-- Monthly partner settlement lines: what the client paid, what we keep, what the partner earns.
CREATE TABLE IF NOT EXISTS partner_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  partner_id TEXT NOT NULL REFERENCES partners(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  period TEXT NOT NULL,
  retail_cents INTEGER NOT NULL,
  net_revenue_cents INTEGER NOT NULL,
  partner_earnings_cents INTEGER NOT NULL,
  UNIQUE (partner_id, account_id, period)
);

-- Monthly revenue snapshot per account (seeded history + live rollups) for MRR charts.
CREATE TABLE IF NOT EXISTS revenue_months (
  account_id TEXT NOT NULL,
  month TEXT NOT NULL,
  plan TEXT NOT NULL,
  mrr_cents INTEGER NOT NULL,
  usage_cents INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, month)
);
`;

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DB(new DatabaseSync(path));
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);
  return db;
}

export const nowIso = () => new Date().toISOString();
