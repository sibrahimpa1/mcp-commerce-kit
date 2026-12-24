import { randomUUID, createHash, randomBytes } from "node:crypto";
import { Router, json, type Request, type Response } from "express";
import { z } from "zod";
import type { Config } from "../config.js";
import { nowIso, type DB } from "../db.js";
import { accountNow, getAccount } from "../accounts.js";
import { rateLimit, sameOriginOnly } from "../http.js";
import { decideWith, resolveAccess, rulesFor, FEATURES } from "../billing/entitlements.js";
import { flushUsage } from "../billing/metering.js";
import { fixFindings, reconcile } from "../billing/reconcile.js";
import { PLANS, type PlanId } from "../billing/plans.js";
import { DemoBilling, receiveWebhook, signPayload, type BillingProvider, type MeterFault } from "../billing/stripe.js";
import { addRule, advanceClock, changePlan, endRule, envFor, extend, Refused, resetClock, setCancel, setCard, setSpendLimit, undo } from "../billing/subscriptions.js";
import { previewChange } from "../billing/lifecycle.js";
import { createGrant, revokeGrant } from "../oauth/grants.js";
import { accountDetail, listAccounts } from "./accounts.js";
import { requireOperator, sessionRouter } from "./auth.js";
import type { Trace } from "./requests.js";

const Version = z.number().int().optional();
const RuleSchema = z
  .object({
    version: Version,
    kind: z.enum(["feature", "block", "calls", "plan"]),
    feature: z.enum(FEATURES as [string, ...string[]]).nullish(),
    plan: z.enum(["pro", "business"]).nullish(),
    amount: z.number().int().min(1).max(1_000_000).nullish(),
    reason: z.string().trim().min(3).max(200),
    days: z.number().int().min(1).max(730).nullish(),
  })
  .refine((r) => (r.kind === "calls" ? r.amount : r.kind === "plan" ? r.plan : r.feature), "The rule is missing its feature, plan or amount.");

const ListSchema = z.object({
  filter: z.enum(["attention", "trialing", "active", "past_due", "canceled", "free", "all"]).default("attention"),
  q: z.string().trim().max(100).default(""),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const RequestsSchema = z.object({
  account: z.string().max(40).optional(),
  outcome: z.enum(["ok", "gated", "quota", "budget", "error", "denied"]).optional(),
  tool: z.string().max(60).optional(),
  after: z.coerce.number().int().min(0).optional(),
  before: z.coerce.number().int().min(1).optional(),
});

export function consoleRouter(cfg: Config, db: DB, billing: BillingProvider): Router {
  const r = Router();
  r.use("/api", rateLimit(900), sameOriginOnly);
  r.use(sessionRouter(cfg));
  r.use("/api/console", requireOperator(cfg), json({ limit: "64kb" }));

  /** Answer a refusal as 4xx with its message; let anything else reach the error handler. */
  const act = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out ?? { ok: true });
    } catch (e) {
      if (e instanceof Refused) { res.status(e.status).json({ error: e.message }); return; }
      if (e instanceof z.ZodError) { res.status(400).json({ error: e.issues[0]?.message ?? "Invalid input" }); return; }
      throw e;
    }
  };
  const id = (req: Request) => {
    const a = getAccount(db, String(req.params.id));
    if (!a) throw new Refused("Account not found", 404);
    return a.id;
  };
  const demoOnly = () => {
    if (!cfg.demoBilling) throw new Refused("Stripe manages this subscription. Change it there and it shows up here.");
  };
  const detail = (accountId: string) => accountDetail(db, accountId)!;

  // --- Accounts
  r.get("/api/console/meta", act(() => ({ billing: billing.mode, needsKey: !!cfg.adminKey, mcpUrl: cfg.mcpUrl, plans: Object.values(PLANS) })));
  r.get("/api/console/accounts", act((req) => { const q = ListSchema.parse(req.query); return listAccounts(db, { filter: q.filter, search: q.q, offset: q.offset }); }));
  r.get("/api/console/accounts/:id", act((req) => detail(id(req))));
  r.post("/api/console/accounts/:id/rules", act((req) => { const b = RuleSchema.parse(req.body); addRule(db, id(req), b.version, b); return detail(id(req)); }));
  r.post("/api/console/accounts/:id/rules/:rule/end", act((req) => { endRule(db, id(req), Version.parse(req.body?.version), String(req.params.rule)); return detail(id(req)); }));
  r.post("/api/console/accounts/:id/plan/preview", act((req) => {
    const a = getAccount(db, id(req))!;
    return previewChange(a, z.enum(["pro", "business"]).parse(req.body?.plan), accountNow(a), envFor(db, a).rate);
  }));
  r.post("/api/console/accounts/:id/plan", act((req) => { demoOnly(); const b = z.object({ version: Version, plan: z.enum(["pro", "business"]) }).parse(req.body); changePlan(db, id(req), b.version, b.plan); return detail(id(req)); }));
  r.post("/api/console/accounts/:id/cancel", act((req) => { demoOnly(); const b = z.object({ version: Version, cancel: z.boolean() }).parse(req.body); setCancel(db, id(req), b.version, b.cancel); return detail(id(req)); }));
  r.post("/api/console/accounts/:id/card", act((req) => { demoOnly(); const b = z.object({ version: Version, card: z.enum(["ok", "declined"]) }).parse(req.body); setCard(db, id(req), b.version, b.card); return detail(id(req)); }));
  r.post("/api/console/accounts/:id/limit", act((req) => { const b = z.object({ version: Version, cents: z.number().int().min(0).max(1_000_000).nullable() }).parse(req.body); setSpendLimit(db, id(req), b.version, b.cents); return detail(id(req)); }));
  r.post("/api/console/accounts/:id/extend", act((req) => { const b = z.object({ version: Version, days: z.number().int().min(1).max(90) }).parse(req.body); extend(db, id(req), b.version, b.days); return detail(id(req)); }));
  r.post("/api/console/accounts/:id/clock", act((req) => { demoOnly(); const b = z.object({ version: Version, to: z.iso.datetime() }).parse(req.body); advanceClock(db, id(req), b.version, new Date(b.to)); return detail(id(req)); }));
  r.delete("/api/console/accounts/:id/clock", act((req) => { demoOnly(); resetClock(db, id(req), Version.parse(req.body?.version)); return detail(id(req)); }));
  r.post("/api/console/accounts/:id/undo", act((req) => { undo(db, id(req), z.number().int().parse(req.body?.auditId)); return detail(id(req)); }));
  r.post("/api/console/accounts/:id/grants/revoke", act((req) => {
    const accountId = id(req);
    const b = z.object({ grantId: z.string().max(40).optional() }).parse(req.body);
    const rows = db.prepare("SELECT id FROM oauth_grants WHERE account_id = ? AND revoked_at IS NULL").all(accountId) as { id: string }[];
    const targets = b.grantId ? rows.filter((g) => g.id === b.grantId) : rows;
    if (!targets.length) throw new Refused("No active session to end.");
    for (const g of targets) revokeGrant(db, g.id, "console");
    db.prepare("INSERT INTO audit_log (at, actor, account_id, action, detail, version_after) VALUES (?, 'console', ?, 'sessions', ?, ?)").run(nowIso(), accountId, targets.length === 1 ? "Ended 1 session" : `Ended ${targets.length} sessions`, getAccount(db, accountId)!.version);
    return detail(accountId);
  }));

  // --- Requests
  const COLS = "q.id, q.at, q.account_id AS accountId, a.business_name AS business, a.email, COALESCE(c.client_name, q.client_id) AS client, q.method, q.tool, q.outcome, q.status, q.duration_ms AS ms";
  const FROM = "FROM request_log q LEFT JOIN accounts a ON a.id = q.account_id LEFT JOIN oauth_clients c ON c.client_id = q.client_id";
  r.get("/api/console/requests", act((req) => {
    const q = RequestsSchema.parse(req.query);
    const where: string[] = [], p: unknown[] = [];
    const add = (sql: string, v: unknown) => { if (v !== undefined && v !== "") { where.push(sql); p.push(v); } };
    add("q.account_id = ?", q.account); add("q.outcome = ?", q.outcome); add("q.tool = ?", q.tool); add("q.id > ?", q.after); add("q.id < ?", q.before);
    const list = (order: "ASC" | "DESC") => db.prepare(`SELECT ${COLS} ${FROM} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY q.id ${order} LIMIT 100`).all(...p);
    // Catching up starts at the oldest missed row, so a busy moment never leaves a gap in the list.
    if (q.after !== undefined) return { rows: list("ASC").reverse() };
    const rows = list("DESC");
    const since = new Date(Date.now() - 86_400_000).toISOString();
    return {
      rows,
      counts: db.prepare("SELECT outcome, COUNT(*) AS n FROM request_log WHERE at >= ? GROUP BY outcome").all(since),
      tools: (db.prepare("SELECT DISTINCT tool FROM request_log WHERE tool IS NOT NULL ORDER BY tool").all() as { tool: string }[]).map((t) => t.tool),
    };
  }));
  r.get("/api/console/requests/:rid", act((req) => {
    const row = db.prepare(`SELECT ${COLS}, q.args, q.trace, q.grant_id AS grantId ${FROM} WHERE q.id = ?`).get(Number(req.params.rid) || 0) as { args: string | null; trace: string | null } | undefined;
    if (!row) throw new Refused("Request not found", 404);
    const trace = row.trace ? (JSON.parse(row.trace) as Trace) : null;
    return { ...row, args: row.args ? JSON.parse(row.args) : null, trace, whatIf: trace ? whatIf(trace) : null };
  }));

  /** The same call decided again on every plan, with the usage it had at the time. */
  function whatIf(t: Trace) {
    const at = new Date(t.at);
    const base = { ...t.account, id: "", email: "" } as never as Parameters<typeof resolveAccess>[0];
    return (["free", "pro", "business"] as PlanId[]).map((plan) => {
      const acct = { ...base, plan, status: plan === "free" ? "free" : "active", period_start: t.at, period_end: null, test_clock: null } as typeof base;
      return { plan, decision: decideWith(resolveAccess(acct, t.rules, at), t.feature, t.used, !t.trialUsed && plan === "free", t.comped) };
    });
  }

  /** Make a real call as an account, through the same HTTP endpoint and checks as any client. Demo mode only. */
  r.post("/api/console/call", act(async (req) => {
    demoOnly();
    const b = z.object({ accountId: z.string().max(40), tool: z.string().regex(/^[a-z_]{1,40}$/), args: z.record(z.string(), z.unknown()) }).parse(req.body);
    const a = getAccount(db, b.accountId);
    if (!a) throw new Refused("Account not found", 404);
    const secret = `wat_${randomBytes(32).toString("base64url")}`;
    const hash = createHash("sha256").update(secret).digest("hex");
    db.prepare("INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris, registration, created_at) VALUES ('wattle-console', 'Console test call', '[]', 'preregistered', ?)").run(nowIso());
    const grant = db.prepare("SELECT id FROM oauth_grants WHERE account_id = ? AND client_id = 'wattle-console' AND revoked_at IS NULL").get(a.id) as { id: string } | undefined;
    const grantId = grant?.id ?? createGrant(db, a.id, "wattle-console", "wattle:tools");
    db.prepare("INSERT INTO tokens (token_hash, kind, client_id, account_id, scope, resource, expires_at, grant_id) VALUES (?, 'access', 'wattle-console', ?, 'wattle:tools', ?, ?, ?)").run(hash, a.id, cfg.mcpUrl, Math.floor(Date.now() / 1000) + 30, grantId);
    const last = (db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM request_log").get() as { n: number }).n;
    try {
      const res = await fetch(`http://127.0.0.1:${cfg.port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: b.tool, arguments: b.args } }),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      const line = text.startsWith("{") ? text : (text.match(/^data: (.*)$/m)?.[1] ?? "{}");
      const msg = JSON.parse(line) as { result?: { content?: { text?: string }[]; structuredContent?: unknown; isError?: boolean }; error?: { message: string } };
      await new Promise((ok) => setImmediate(ok)); // the log row is written when the response finishes
      const row = db.prepare("SELECT id FROM request_log WHERE id > ? AND grant_id = ? ORDER BY id DESC LIMIT 1").get(last, grantId) as { id: number } | undefined;
      return { status: res.status, requestId: row?.id ?? null, text: msg.result?.content?.[0]?.text ?? msg.error?.message ?? "", data: msg.result?.structuredContent ?? null, isError: !!msg.error || !!msg.result?.isError };
    } finally {
      db.prepare("DELETE FROM tokens WHERE token_hash = ?").run(hash);
    }
  }));

  // --- Webhook deliveries
  const DCOLS = "d.id, d.event_id AS eventId, d.type, d.account_id AS accountId, a.business_name AS business, a.email, d.event_created AS created, d.received_at AS at, d.source, d.outcome, d.detail, d.replay_of AS replayOf";
  r.get("/api/console/deliveries", act((req) => {
    const q = z.object({ outcome: z.enum(["applied", "duplicate", "ignored", "stale", "unmatched", "rejected", "failed"]).optional(), after: z.coerce.number().int().optional(), before: z.coerce.number().int().optional() }).parse(req.query);
    const rows = db.prepare(`SELECT ${DCOLS} FROM webhook_deliveries d LEFT JOIN accounts a ON a.id = d.account_id WHERE (?1 IS NULL OR d.outcome = ?1) AND d.id > ?2 AND d.id < ?3 ORDER BY d.id ${q.after === undefined ? "DESC" : "ASC"} LIMIT 100`).all(q.outcome ?? null, q.after ?? 0, q.before ?? Number.MAX_SAFE_INTEGER);
    if (q.after !== undefined) rows.reverse(); // see above
    return { rows, counts: db.prepare("SELECT outcome, COUNT(*) AS n FROM webhook_deliveries GROUP BY outcome").all() };
  }));
  const delivery = (did: string) => {
    const d = db.prepare(`SELECT ${DCOLS}, d.payload FROM webhook_deliveries d LEFT JOIN accounts a ON a.id = d.account_id WHERE d.id = ?`).get(Number(did) || 0) as { id: number; payload: string | null; eventId: string | null; accountId: string | null } | undefined;
    if (!d) throw new Refused("Delivery not found", 404);
    return d;
  };
  r.get("/api/console/deliveries/:did", act((req) => {
    const d = delivery(String(req.params.did));
    return { ...d, payload: d.payload ? JSON.parse(d.payload) : null, attempts: d.eventId ? db.prepare("SELECT id, received_at AS at, source, outcome, detail FROM webhook_deliveries WHERE event_id = ? ORDER BY id").all(d.eventId) : [] };
  }));
  r.post("/api/console/deliveries/:did/replay", act((req) => {
    const d = delivery(String(req.params.did));
    if (!d.payload) throw new Refused("The payload was not kept, so there is nothing to replay.");
    const owner = d.accountId ? getAccount(db, d.accountId) : undefined;
    if (owner?.test_clock) throw new Refused("This account runs on a test clock. Reset it first.");
    return receiveWebhook(db, d.payload, signPayload(d.payload, cfg.stripeWebhookSecret), cfg.stripeWebhookSecret, "replay", d.id);
  }));
  r.post("/api/console/deliveries/test", act((req) => {
    demoOnly();
    const b = z.object({
      accountId: z.string().max(40),
      type: z.enum(["invoice.payment_failed", "customer.subscription.updated", "customer.subscription.deleted", "invoice.paid"]),
      plan: z.enum(["pro", "business"]).default("pro"),
      fault: z.enum(["none", "late", "twice", "signature"]).default("none"),
    }).parse(req.body);
    const a = getAccount(db, b.accountId);
    if (!a) throw new Refused("Account not found", 404);
    if (a.test_clock) throw new Refused("This account runs on a test clock. Reset it first.");
    const created = Math.floor(Date.now() / 1000) - (b.fault === "late" ? 86_400 : 0);
    const customer = a.stripe_customer_id ?? `cus_demo_${a.id.slice(5)}`;
    const subscription = a.stripe_subscription_id ?? a.ended_subscription_id ?? `sub_demo_${randomUUID().slice(0, 12)}`;
    const meta = { account_id: a.id, plan: b.plan };
    const cents = PLANS[b.plan].monthlyCents;
    const object = b.type.startsWith("invoice.")
      ? { object: "invoice", id: `in_demo_${randomUUID().slice(0, 12)}`, customer, currency: "aud", ...(b.type === "invoice.paid" ? { amount_paid: cents } : { amount_due: cents, attempt_count: 1 }), parent: { type: "subscription_details", subscription_details: { subscription, metadata: meta } } }
      : { object: "subscription", id: subscription, customer, status: b.type.endsWith("deleted") ? "canceled" : "active", metadata: meta, items: { data: [{ price: { metadata: { plan: b.plan } } }] } };
    const payload = JSON.stringify({ id: `evt_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`, object: "event", type: b.type, created, livemode: false, data: { object } });
    const secret = cfg.stripeWebhookSecret;
    const send = () => receiveWebhook(db, payload, signPayload(payload, b.fault === "signature" ? `${secret}x` : secret), secret, "demo");
    const first = send();
    return b.fault === "twice" ? send() : first;
  }));

  // --- Metering
  const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "month must be YYYY-MM");
  const metering = async (month: string) => ({
    ...(await reconcile(db, billing, month)),
    billing: billing.mode,
    months: (db.prepare("SELECT DISTINCT substr(day, 1, 7) AS m FROM meter_batches ORDER BY m DESC LIMIT 12").all() as { m: string }[]).map((x) => x.m),
    unbatched: (db.prepare("SELECT COUNT(*) AS n FROM usage_events WHERE billable = 1 AND reported = 0 AND batch_id IS NULL").get() as { n: number }).n,
    days: dailyTotals(month),
  });
  function dailyTotals(month: string) {
    const ours = db.prepare("SELECT day, SUM(calls) AS n FROM meter_batches WHERE day LIKE ? AND state NOT IN ('partner','no_customer') GROUP BY day").all(`${month}-%`) as { day: string; n: number }[];
    const theirs = cfg.demoBilling ? (db.prepare("SELECT substr(used_at, 1, 10) AS day, SUM(calls) AS n FROM demo_meter_events WHERE used_at LIKE ? AND cancelled_at IS NULL GROUP BY 1").all(`${month}-%`) as { day: string; n: number }[]) : [];
    const days = [...new Set([...ours, ...theirs].map((d) => d.day))].sort();
    return days.map((day) => ({ day, ours: ours.find((d) => d.day === day)?.n ?? 0, theirs: theirs.find((d) => d.day === day)?.n ?? 0 }));
  }
  const monthOf = (v: unknown) => Month.parse(v ?? nowIso().slice(0, 7));
  r.get("/api/console/metering", act((req) => metering(monthOf(req.query.month))));
  r.post("/api/console/metering/send", act(async (req) => {
    const b = z.object({ month: Month.optional(), fault: z.enum(["down", "timeout", "lost"]).optional() }).parse(req.body ?? {});
    if (b.fault) { demoOnly(); if (billing instanceof DemoBilling) billing.fault = b.fault satisfies MeterFault; }
    const sent = await flushUsage(db, billing);
    if (billing instanceof DemoBilling) billing.fault = null;
    return { sent, ...(await metering(monthOf(b.month))) };
  }));
  r.post("/api/console/metering/fix", act(async (req) => {
    const b = z.object({ month: Month, keys: z.array(z.string().max(80)).min(1).max(1000) }).parse(req.body);
    const out = await fixFindings(db, billing, b.month, b.keys);
    return { ...out, ...(await metering(b.month)) };
  }));

  return r;
}
