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
  private depth = 0;
  /**
   * Wrap fn in a transaction, rolling back on error (same shape as
   * better-sqlite3). IMMEDIATE takes the write lock up front, so a read inside
   * the transaction can't go stale before the write that depends on it. Nested
   * calls become savepoints.
   */
  transaction<A extends unknown[], R>(fn: (...args: A) => R) {
    return (...args: A): R => {
      const depth = this.depth;
      this.raw.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT sp_${depth}`);
      this.depth = depth + 1;
      try {
        const out = fn(...args);
        this.raw.exec(depth === 0 ? "COMMIT" : `RELEASE sp_${depth}`);
        this.depth = depth;
        return out;
      } catch (e) {
        this.depth = depth;
        // SQLite may already have rolled back by itself (disk full, for one); keep the first error.
        try { this.raw.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO sp_${depth}; RELEASE sp_${depth}`); } catch { /* nothing left to undo */ }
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

/**
 * Schema changes after the first release. Each entry runs once, in order, and
 * is recorded in PRAGMA user_version, so an existing database upgrades in place.
 */
const MIGRATIONS: string[] = [
  // 1: OAuth grants, event ordering, metering outbox, invoice counter.
  `
  CREATE TABLE oauth_grants (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    client_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    revoke_reason TEXT
  );
  CREATE INDEX oauth_grants_account ON oauth_grants(account_id);
  ALTER TABLE tokens ADD COLUMN grant_id TEXT;
  ALTER TABLE auth_codes ADD COLUMN grant_id TEXT;
  ALTER TABLE oauth_clients ADD COLUMN fetched_at TEXT;
  INSERT INTO oauth_grants (id, account_id, client_id, scope, created_at)
    SELECT 'grt_' || lower(hex(randomblob(8))), account_id, client_id, MAX(scope), strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM tokens GROUP BY account_id, client_id;
  UPDATE tokens SET grant_id = (SELECT g.id FROM oauth_grants g WHERE g.account_id = tokens.account_id AND g.client_id = tokens.client_id);
  CREATE INDEX tokens_grant ON tokens(grant_id);

  ALTER TABLE accounts ADD COLUMN stripe_event_at INTEGER;
  ALTER TABLE accounts ADD COLUMN period_end TEXT;
  ALTER TABLE accounts ADD COLUMN grace_ends_at TEXT;
  ALTER TABLE accounts ADD COLUMN ended_subscription_id TEXT;
  ALTER TABLE accounts ADD COLUMN invoice_seq INTEGER NOT NULL DEFAULT 0;
  UPDATE accounts SET invoice_seq = COALESCE((SELECT MAX(CAST(substr(number, 5) AS INTEGER)) FROM invoices i WHERE i.account_id = accounts.id AND i.status = 'final'), 0);

  -- One row per arrival, including rejected and repeated ones. webhook_events stays the idempotency key.
  CREATE TABLE webhook_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT,
    type TEXT NOT NULL,
    account_id TEXT,
    event_created INTEGER,
    received_at TEXT NOT NULL,
    source TEXT NOT NULL,
    outcome TEXT NOT NULL,
    detail TEXT,
    payload TEXT,
    replay_of INTEGER
  );
  CREATE INDEX webhook_deliveries_event ON webhook_deliveries(event_id);

  -- Outbox for Stripe meter events: written before the call, so a retry reuses the same identifier.
  CREATE TABLE meter_batches (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    day TEXT NOT NULL,
    usage_at TEXT NOT NULL,
    calls INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','held','no_customer','partner')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_attempt_at TEXT NOT NULL,
    first_attempt_at TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
  );
  CREATE INDEX meter_batches_state ON meter_batches(state, next_attempt_at);
  CREATE INDEX meter_batches_account_day ON meter_batches(account_id, day);
  ALTER TABLE usage_events ADD COLUMN batch_id TEXT;
  CREATE INDEX usage_unbatched ON usage_events(account_id) WHERE billable = 1 AND reported = 0;
  `,
  // 2: entitlement rules, lifecycle engine, audit with undo, request log, meter reconciliation.
  `
  ALTER TABLE accounts ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE accounts ADD COLUMN anchor_day INTEGER;
  ALTER TABLE accounts ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE accounts ADD COLUMN pending_plan TEXT;
  ALTER TABLE accounts ADD COLUMN card TEXT NOT NULL DEFAULT 'ok' CHECK (card IN ('ok','declined'));
  ALTER TABLE accounts ADD COLUMN dunning_attempt INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE accounts ADD COLUMN balance_cents INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE accounts ADD COLUMN test_clock TEXT;
  ALTER TABLE accounts ADD COLUMN clock_snapshot TEXT;
  CREATE INDEX accounts_status ON accounts(status, period_end);
  CREATE INDEX funnel_account ON funnel_events(account_id, type);

  CREATE TABLE entitlement_rules (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    -- feature: allow one feature | block: deny one feature | calls: one-off call credit | plan: raise to a plan
    kind TEXT NOT NULL CHECK (kind IN ('feature','block','calls','plan')),
    feature TEXT,
    plan TEXT,
    amount INTEGER,
    reason TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX rules_account ON entitlement_rules(account_id);

  CREATE TABLE billing_invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    kind TEXT NOT NULL CHECK (kind IN ('start','renewal','change')),
    status TEXT NOT NULL CHECK (status IN ('paid','open','void')),
    lines TEXT NOT NULL,
    total_cents INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX billing_invoices_account ON billing_invoices(account_id);

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    action TEXT NOT NULL,
    detail TEXT NOT NULL,
    before TEXT,
    version_after INTEGER NOT NULL,
    undone_at TEXT
  );
  CREATE INDEX audit_account ON audit_log(account_id);

  ALTER TABLE usage_events ADD COLUMN rule_id TEXT;
  CREATE INDEX usage_rule ON usage_events(rule_id) WHERE rule_id IS NOT NULL;
  -- Closed days: usage_events older than 90 days are folded into this.
  CREATE TABLE usage_daily (
    account_id TEXT NOT NULL REFERENCES accounts(id),
    day TEXT NOT NULL,
    calls INTEGER NOT NULL,
    PRIMARY KEY (account_id, day)
  ) WITHOUT ROWID;

  CREATE TABLE request_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    account_id TEXT,
    client_id TEXT,
    grant_id TEXT,
    method TEXT NOT NULL,
    tool TEXT,
    -- ok | gated | quota | error | denied (no or bad token)
    outcome TEXT NOT NULL,
    status INTEGER NOT NULL,
    duration_ms REAL NOT NULL,
    args TEXT,
    trace TEXT
  );
  CREATE INDEX request_account ON request_log(account_id, id);

  -- Demo mode only: stands in for what Stripe's meter has recorded.
  CREATE TABLE demo_meter_events (
    identifier TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    calls INTEGER NOT NULL,
    used_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    cancelled_at TEXT
  );
  CREATE INDEX demo_meter_time ON demo_meter_events(used_at);
  `,
  // 3: what paid for a call, so a plan at no charge never turns into extra calls on an invoice.
  `
  ALTER TABLE usage_events ADD COLUMN paid_by TEXT;
  `,
  // 4: the most a customer lets extra calls cost in one billing period, GST included. NULL: no limit.
  `
  ALTER TABLE accounts ADD COLUMN spend_limit_cents INTEGER;
  `,
];

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DB(new DatabaseSync(path));
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export function migrate(db: DB) {
  const at = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  for (let v = at; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
}

export const nowIso = () => new Date().toISOString();

/** Drop what has no further use: expired credentials, and webhook payloads after 30 days. */
export function prune(db: DB, now = Date.now()) {
  const sec = Math.floor(now / 1000);
  db.prepare("DELETE FROM auth_codes WHERE expires_at < ?").run(sec - 86_400);
  db.prepare("DELETE FROM tokens WHERE expires_at < ?").run(sec);
  db.prepare("UPDATE webhook_deliveries SET payload = NULL WHERE payload IS NOT NULL AND received_at < ?").run(new Date(now - 30 * 86_400_000).toISOString());
}
