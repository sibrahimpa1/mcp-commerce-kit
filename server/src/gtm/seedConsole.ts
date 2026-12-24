import type { DB } from "../db.js";
import { GRACE_DAYS, addMonths, callsUsed, getAccount, usageWindow, type Account } from "../accounts.js";
import { decide, rulesFor, type Rule } from "../billing/entitlements.js";
import { callsWithin, exGst, overageCents, PLANS, type Feature, type PlanId } from "../billing/plans.js";
import { RETRY_DAYS } from "../billing/lifecycle.js";
import type { Trace } from "../console/requests.js";
import { mulberry32 } from "./seed.js";

/**
 * Operational detail for the synthetic accounts: daily usage, billing periods,
 * sessions, requests, webhook deliveries and a meter that disagrees with our
 * ledger in a handful of known places. Uses its own random stream, so the
 * funnel history above it stays the same.
 */
const DAY = 86_400_000;
const TOOLS: [string, Feature, number][] = [
  ["calculate_gst", "gst_calculator", 34], ["check_abn", "abn_lookup", 28], ["create_invoice", "invoice_create", 18],
  ["finalize_invoice", "invoice_finalize", 9], ["estimate_bas", "bas_estimate", 6], ["check_abns_bulk", "abn_bulk", 5],
];
const ARGS: Record<string, unknown> = {
  calculate_gst: { amount: "number", mode: "extract" },
  check_abn: { abn: "string(14)" },
  create_invoice: { seller: { name: "string(23)", abn: "string(14)" }, buyer: { name: "string(12)" }, lines: [{ description: "string(18)", quantity: "number", unitPrice: "number" }, "2 more"], dueInDays: 14 },
  finalize_invoice: { invoiceId: "inv_4f1c22ab" },
  estimate_bas: { transactions: [{ kind: "sale", amount: "number", category: "taxable" }, "41 more"] },
  check_abns_bulk: { abns: ["string(14)", "27 more"] },
};

export function seedConsole(db: DB, now = new Date()) {
  const rand = mulberry32(8675309);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  const iso = (t: number) => new Date(t).toISOString();
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join("");
  const T = now.getTime();
  const thisMonth = now.toISOString().slice(0, 7);

  db.transaction(() => {
    // --- Usage by day, from the monthly totals. The running month only has the days so far.
    const day = db.prepare("INSERT OR REPLACE INTO usage_daily (account_id, day, calls) VALUES (?, ?, ?)");
    const months = db.prepare("SELECT r.account_id, r.month, r.calls, a.created_at FROM revenue_months r JOIN accounts a ON a.id = r.account_id WHERE a.synthetic = 1 ORDER BY r.account_id, r.month").all() as { account_id: string; month: string; calls: number; created_at: string }[];
    const setCalls = db.prepare("UPDATE revenue_months SET calls = ? WHERE account_id = ? AND month = ?");
    for (const m of months) {
      const first = Date.parse(`${m.month}-01T00:00:00Z`);
      const last = addMonths(new Date(first), 1).getTime() - DAY;
      const from = Math.max(first, Date.parse(m.created_at.slice(0, 10)));
      const to = Math.min(last, T);
      const span = Math.floor((to - from) / DAY) + 1;
      let calls = m.month === thisMonth ? Math.round((m.calls * span) / ((last - from) / DAY + 1)) : m.calls;
      if (m.month === thisMonth) setCalls.run(calls, m.account_id, m.month);
      const active = Math.max(1, Math.min(span, Math.ceil(calls / 9)));
      for (let i = 0; i < active && calls > 0; i++) {
        const t = from + Math.floor(((i + rand()) * span) / active) * DAY;
        const n = i === active - 1 ? calls : Math.min(calls, Math.max(1, Math.round((calls / (active - i)) * (0.5 + rand()))));
        day.run(m.account_id, iso(Math.min(t, to)).slice(0, 10), n);
        calls -= n;
      }
    }

    // --- Billing periods and invoices for paying accounts.
    const paid = db.prepare("SELECT a.*, f.created_at AS since FROM accounts a JOIN funnel_events f ON f.account_id = a.id AND f.type = 'converted' WHERE a.synthetic = 1 AND a.status = 'active' ORDER BY a.id").all() as (Account & { since: string })[];
    const setPeriod = db.prepare("UPDATE accounts SET period_start = ?, period_end = ?, anchor_day = ?, stripe_customer_id = ?, stripe_subscription_id = ? WHERE id = ?");
    const inv = db.prepare("INSERT INTO billing_invoices (account_id, kind, status, lines, total_cents, created_at) VALUES (?, ?, 'paid', ?, ?, ?)");
    const between = db.prepare("SELECT COALESCE(SUM(calls), 0) AS n FROM usage_daily WHERE account_id = ? AND day >= ? AND day < ?");
    const resellers = new Set((db.prepare("SELECT id FROM partners WHERE model = 'reseller'").all() as { id: string }[]).map((p) => p.id));
    for (const a of paid) {
      const since = new Date(a.since);
      const anchor = since.getUTCDate();
      const rate = a.partner_id && resellers.has(a.partner_id) ? 0.7 : 1;
      let start = since, end = addMonths(start, 1, anchor);
      inv.run(a.id, "start", JSON.stringify([{ label: `${PLANS[a.plan].name}, monthly`, cents: Math.round(PLANS[a.plan].monthlyCents * rate) }]), Math.round(PLANS[a.plan].monthlyCents * rate), start.toISOString());
      while (end <= now) {
        const { n } = between.get(a.id, start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)) as { n: number };
        const over = Math.round(overageCents(a.plan, n) * rate);
        const lines = [{ label: `${PLANS[a.plan].name}, monthly`, cents: Math.round(PLANS[a.plan].monthlyCents * rate) }, ...(over ? [{ label: `${PLANS[a.plan].name} calls above allowance`, cents: over }] : [])];
        inv.run(a.id, "renewal", JSON.stringify(lines), lines.reduce((s, l) => s + l.cents, 0), end.toISOString());
        start = end;
        end = addMonths(start, 1, anchor);
      }
      setPeriod.run(start.toISOString(), end.toISOString(), anchor, `cus_demo_${a.id.slice(5)}`, `sub_demo_${a.id.slice(5)}`, a.id);
    }

    // --- Accounts in the middle of something.
    const direct = paid.filter((a) => !a.partner_id);
    // Overdue: accounts whose own renewal fell in the last week, so the invoice history stays monthly.
    const renewedOn = (a: Account) => Date.parse(getAccount(db, a.id)!.period_start);
    const due = direct.filter((a) => renewedOn(a) > Date.parse(a.since) && T - renewedOn(a) < 6.5 * DAY).sort((x, y) => renewedOn(x) - renewedOn(y));
    const overdue = due.filter((_, i) => i % Math.max(1, Math.floor(due.length / 4)) === 0).slice(0, 4);
    for (const a of overdue) {
      const failed = renewedOn(a);
      db.prepare("UPDATE accounts SET status = 'past_due', card = 'declined', dunning_attempt = ?, grace_ends_at = ? WHERE id = ?").run(
        1 + RETRY_DAYS.filter((d) => T - failed >= d * DAY).length, iso(failed + GRACE_DAYS * DAY), a.id);
      db.prepare("UPDATE billing_invoices SET status = 'open' WHERE id = (SELECT MAX(id) FROM billing_invoices WHERE account_id = ?)").run(a.id);
    }
    const rest = direct.filter((a) => !overdue.includes(a));
    for (const a of [rest[3], rest[21]].filter(Boolean)) db.prepare("UPDATE accounts SET cancel_at_period_end = 1 WHERE id = ?").run(a.id);
    const shrinking = rest.find((a) => a.plan === "business");
    if (shrinking) db.prepare("UPDATE accounts SET pending_plan = 'pro' WHERE id = ?").run(shrinking.id);

    const freeActive = db.prepare("SELECT a.* FROM accounts a JOIN funnel_events f ON f.account_id = a.id AND f.type = 'activated' WHERE a.synthetic = 1 AND a.status = 'free' AND a.created_at < ? ORDER BY a.created_at DESC LIMIT 60").all(iso(T - 20 * DAY)) as Account[];
    const today = now.toISOString().slice(0, 10);
    [50, 49, 48, 47, 46].forEach((target, i) => {
      const a = freeActive[i * 7];
      if (!a) return;
      const have = callsUsed(db, getAccount(db, a.id)!, now);
      if (have < target) db.prepare("INSERT INTO usage_daily (account_id, day, calls) VALUES (?, ?, ?) ON CONFLICT(account_id, day) DO UPDATE SET calls = calls + excluded.calls").run(a.id, today, target - have);
    });

    // --- Spend limits: one reached, one close, one with room.
    const over = rest.slice(0, 46).filter((a) => ![rest[1], rest[3], rest[9], rest[14], rest[21], shrinking].includes(a)).map((a) => ({ a, used: callsUsed(db, getAccount(db, a.id)!, now), start: Date.parse(getAccount(db, a.id)!.period_start) }))
      .filter((x) => T - x.start > 4 * DAY).sort((x, y) => y.used / PLANS[y.a.plan].includedCalls - x.used / PLANS[x.a.plan].includedCalls);
    const limited: Account[] = [];
    ([[500, 1], [1000, 0.86], [2000, 0.3]] as const).forEach(([cents, share], i) => {
      const x = over[i];
      if (!x) return;
      limited.push(x.a);
      const included = PLANS[x.a.plan].includedCalls;
      // The heaviest users may be past a round number already; then their limit is the next one up.
      let limit: number = cents;
      while (callsWithin(x.a.plan, limit) * share < x.used - included * (1 - share)) limit += 500;
      const target = Math.floor(included + (callsWithin(x.a.plan, limit) - included) * share);
      if (target > x.used) db.prepare("INSERT INTO usage_daily (account_id, day, calls) VALUES (?, ?, ?) ON CONFLICT(account_id, day) DO UPDATE SET calls = calls + excluded.calls").run(x.a.id, iso(Math.max(x.start + DAY, T - 2 * DAY)).slice(0, 10), target - x.used);
      db.prepare("UPDATE accounts SET spend_limit_cents = ? WHERE id = ?").run(limit, x.a.id);
    });

    // --- Exceptions to the price book.
    const rule = db.prepare("INSERT INTO entitlement_rules (id, account_id, kind, feature, plan, amount, reason, starts_at, ends_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const grantRule = (a: Account | undefined, r: Partial<Rule> & { kind: Rule["kind"]; reason: string }, from: number, to: number | null) => {
      if (a) rule.run(`rul_${hex(12)}`, a.id, r.kind, r.feature ?? null, r.plan ?? null, r.amount ?? null, r.reason, iso(T - from * DAY), to === null ? null : iso(T + to * DAY), iso(T - from * DAY));
    };
    grantRule(freeActive[7], { kind: "calls", amount: 100, reason: "Import went wrong, support case 4417" }, 2, 28);
    grantRule(freeActive[3], { kind: "feature", feature: "bas_estimate", reason: "Bookkeeper beta" }, 12, 18);
    grantRule(rest[1], { kind: "feature", feature: "abn_bulk", reason: "Trying bulk checks before upgrading" }, 5, 9);
    grantRule(overdue[0], { kind: "calls", amount: 250, reason: "Goodwill after an outage" }, 20, 40);
    grantRule(rest[9], { kind: "plan", plan: "business", reason: "Case study partner" }, 40, 50);
    grantRule(rest[14], { kind: "block", feature: "abn_bulk", reason: "Asked us to switch bulk checks off" }, 8, null);

    // --- Sessions.
    const clients: [string, string, string, string][] = [
      ["https://claude.ai/oauth/client-metadata.json", "Claude", '["https://claude.ai/api/mcp/auth_callback"]', "cimd"],
      ["https://claude.ai/oauth/claude-code-client-metadata", "Claude Code", '["http://localhost/callback"]', "cimd"],
      ["wcl_demo_editor", "Editor plugin", '["http://127.0.0.1/callback"]', "dcr"],
    ];
    for (const c of clients) db.prepare("INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris, registration, created_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?)").run(...c, iso(T - 150 * DAY), iso(T));
    const insGrant = db.prepare("INSERT INTO oauth_grants (id, account_id, client_id, scope, created_at, last_used_at, revoked_at, revoke_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const insToken = db.prepare("INSERT INTO tokens (token_hash, kind, client_id, account_id, scope, resource, expires_at, revoked, grant_id) VALUES (?, 'refresh', ?, ?, ?, 'demo', ?, ?, ?)");
    const cast = [...overdue, ...rest.slice(0, 46), ...freeActive.slice(0, 45)];
    const sessions: { a: Account; id: string; client: string }[] = [];
    cast.forEach((a, i) => {
      for (let k = 0; k < (i % 4 === 0 ? 2 : 1); k++) {
        const client = clients[k ? 1 + (i % 2) : 0][0];
        const id = `grt_${hex(16)}`;
        const scope = k && i % 8 === 0 ? "wattle:read" : "wattle:tools";
        const created = Math.max(Date.parse(a.created_at), T - (4 + rand() * 60) * DAY);
        insGrant.run(id, a.id, client, scope, iso(created), iso(T - rand() * 2 * DAY), null, null);
        const turns = 1 + Math.floor((T - created) / (6 * DAY));
        for (let t = 0; t < turns; t++) insToken.run(hex(64), client, a.id, scope, Math.floor((T + (30 - 6 * (turns - 1 - t)) * DAY) / 1000), t < turns - 1 ? 1 : 0, id);
        sessions.push({ a, id, client });
      }
    });
    const stolen = rest[5];
    if (stolen) insGrant.run(`grt_${hex(16)}`, stolen.id, clients[2][0], "wattle:tools", iso(T - 9 * DAY), iso(T - 0.12 * DAY), iso(T - 0.11 * DAY), "refresh_reused");

    // --- The last day of requests, decided by the real entitlement code.
    const insReq = db.prepare("INSERT INTO request_log (at, account_id, client_id, grant_id, method, tool, outcome, status, duration_ms, args, trace) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const facts = new Map<string, { acct: Account; rules: Rule[]; used: number; trialUsed: boolean }>();
    const factsOf = (id: string) => {
      let f = facts.get(id);
      if (!f) {
        const acct = getAccount(db, id)!;
        facts.set(id, (f = { acct, rules: rulesFor(db, id), used: callsUsed(db, acct, now), trialUsed: !!db.prepare("SELECT 1 FROM funnel_events WHERE account_id = ? AND type = 'trial_started'").get(id) }));
      }
      return f;
    };
    const times = Array.from({ length: 420 }, () => T - Math.pow(rand(), 1.6) * DAY).sort((x, y) => x - y);
    const weight = TOOLS.reduce((s, t) => s + t[2], 0);
    const capped = sessions.find((x) => x.a.id === limited[0]?.id);
    const forced = capped ? [40, 21, 9].map((min) => ({ t: T - min * 60_000, s: capped })) : [];
    for (const { t, s: must } of [...times.map((t) => ({ t, s: undefined as (typeof sessions)[number] | undefined })), ...forced].sort((x, y) => x.t - y.t)) {
      const roll = must ? 1 : rand();
      if (roll < 0.03) { insReq.run(iso(t), null, null, null, "unauthenticated", null, "denied", 401, Math.round(6 + rand() * 10) / 10, null, null); continue; }
      const s = must ?? pick(sessions);
      if (roll < 0.17) { insReq.run(iso(t), s.a.id, s.client, s.id, "tools/list", null, "ok", 200, Math.round(20 + rand() * 40) / 10, null, null); continue; }
      let w = rand() * weight;
      const [tool, feature] = must ? TOOLS[0] : TOOLS.find((x) => (w -= x[2]) < 0) ?? TOOLS[0];
      const f = factsOf(s.a.id);
      const { start } = usageWindow(f.acct, now);
      const used = t < start.getTime() ? 0 : Math.max(0, f.used - Math.floor(((T - t) / DAY) * 6));
      const d = decide(f.acct, feature, used, f.trialUsed, new Date(t), f.rules.filter((r) => Date.parse(r.starts_at) <= t));
      const { plan, status, period_start, period_end, trial_ends_at, grace_ends_at, anchor_day, spend_limit_cents } = f.acct;
      const trace: Trace = { feature, used, trialUsed: f.trialUsed, at: iso(t), decision: d, account: { plan, status, period_start, period_end, trial_ends_at, grace_ends_at, anchor_day, test_clock: null, spend_limit_cents }, rules: f.rules };
      const err = d.allowed && rand() < 0.02;
      insReq.run(iso(t), s.a.id, s.client, s.id, "tools/call", tool, err ? "error" : d.allowed ? "ok" : d.reason === "quota" || d.reason === "budget" ? d.reason : "gated", 200, Math.round(30 + rand() * (tool === "check_abns_bulk" ? 400 : 140)) / 10, JSON.stringify(ARGS[tool]), JSON.stringify(trace));
    }

    // --- Webhook deliveries.
    const insHook = db.prepare("INSERT INTO webhook_deliveries (event_id, type, account_id, event_created, received_at, source, outcome, detail, payload) VALUES (?, ?, ?, ?, ?, 'stripe', ?, ?, ?)");
    const seen = db.prepare("INSERT INTO webhook_events (id, type, processed_at) VALUES (?, ?, ?)");
    const hook = (a: Account, type: string, t: number, outcome: string, o: { detail?: string; plan?: PlanId; status?: string; id?: string; sentAt?: number } = {}) => {
      const id = o.id ?? `evt_demo_${hex(20)}`;
      const plan = o.plan ?? a.plan;
      const meta = { account_id: a.id, plan };
      const cents = PLANS[plan].monthlyCents;
      const customer = `cus_demo_${a.id.slice(5)}`, subscription = `sub_demo_${a.id.slice(5)}`;
      const object = type.startsWith("invoice.")
        ? { object: "invoice", id: `in_demo_${hex(12)}`, customer, currency: "aud", ...(type === "invoice.paid" ? { amount_paid: cents, total_excluding_tax: exGst(cents) } : { amount_due: cents, attempt_count: 1 }), parent: { type: "subscription_details", subscription_details: { subscription, metadata: meta } } }
        : { object: "subscription", id: subscription, customer, status: o.status ?? "active", metadata: meta, items: { data: [{ price: { metadata: { plan } } }] } };
      const created = Math.floor((o.sentAt ?? t - 1500) / 1000);
      insHook.run(id, type, outcome === "unmatched" ? null : a.id, created, iso(t), outcome, o.detail ?? null, JSON.stringify({ id, object: "event", type, created, livemode: false, data: { object } }));
      if (["applied", "ignored", "stale"].includes(outcome)) seen.run(id, type, iso(t));
      return id;
    };
    const renewed = rest.filter((a) => T - Date.parse(getAccount(db, a.id)!.period_start) < 6 * DAY).map((a) => ({ a, t: Date.parse(getAccount(db, a.id)!.period_start) + 4000 }));
    type Item = { t: number; go: () => void };
    const items: Item[] = [];
    for (const { a, t } of renewed) {
      let id = "";
      items.push({ t, go: () => { id = hook(a, "invoice.paid", t, "applied"); } });
      if (rand() < 0.2) items.push({ t: t + 61_000, go: () => { hook(a, "invoice.paid", t + 61_000, "duplicate", { id, sentAt: t - 1500 }); } });
    }
    for (const a of overdue) {
      const t = Date.parse(getAccount(db, a.id)!.period_start) + 3000;
      items.push({ t, go: () => { hook(a, "invoice.payment_failed", t, "applied"); } });
      items.push({ t: t + 2000, go: () => { hook(a, "customer.subscription.updated", t + 2000, "stale", { detail: "older than the last change applied", sentAt: t - 90_000 }); } });
    }
    const stuck = rest.find((a) => a.plan === "pro" && a !== rest[1] && a !== rest[3] && a !== rest[21]);
    if (stuck) items.push({ t: T - 0.2 * DAY, go: () => { hook(stuck, "customer.subscription.updated", T - 0.2 * DAY, "failed", { plan: "business", detail: "handler error" }); } });
    items.push({ t: T - 1.3 * DAY, go: () => { insHook.run(null, "unverified", null, null, iso(T - 1.3 * DAY), "rejected", "signature does not match", null); } });
    items.sort((x, y) => x.t - y.t).forEach((i) => i.go());

    // --- Meter: one batch per paying account and day, this month and last. The meter has the same, except where it doesn't.
    const lastMonth = addMonths(new Date(`${thisMonth}-01T00:00:00Z`), -1).toISOString().slice(0, 7);
    const rows = db.prepare("SELECT u.account_id, u.day, u.calls FROM usage_daily u JOIN accounts a ON a.id = u.account_id WHERE a.synthetic = 1 AND a.stripe_customer_id IS NOT NULL AND u.day >= ? ORDER BY u.day, u.account_id").all(`${lastMonth}-01`) as { account_id: string; day: string; calls: number }[];
    const batch = db.prepare("INSERT INTO meter_batches (id, account_id, day, usage_at, calls, state, attempts, last_error, next_attempt_at, first_attempt_at, created_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const event = db.prepare("INSERT INTO demo_meter_events (identifier, account_id, calls, used_at, received_at) VALUES (?, ?, ?, ?, ?)");
    const heavy = new Set((db.prepare("SELECT u.account_id FROM usage_daily u JOIN accounts a ON a.id = u.account_id WHERE u.day >= ? GROUP BY u.account_id HAVING SUM(u.calls) > CASE a.plan WHEN 'pro' THEN 1000 ELSE 10000 END").all(`${thisMonth}-01`) as { account_id: string }[]).map((x) => x.account_id));
    const current = rows.filter((r) => r.day.startsWith(thisMonth) && r.calls > 4);
    const heavyRows = current.filter((r) => heavy.has(r.account_id));
    const pool = heavyRows.length > 8 ? heavyRows : current;
    const chosen = new Map<unknown, "missing" | "held" | "pending" | "doubled" | "old_double">();
    (["missing", "held", "doubled", "pending", "old_double", "missing"] as const).forEach((what, i) => { const r = pool[Math.floor(((i + 0.5) * pool.length) / 6)]; if (r) chosen.set(r, what); });
    for (const r of rows) {
      const id = `mtr_${hex(32)}`;
      const used = Math.max(Date.parse(`${r.day}T00:00:00Z`), Math.min(Date.parse(`${r.day}T21:00:00Z`), T - 120_000));
      const sent = Math.min(used + 60_000, T);
      const what = chosen.get(r);
      const state = what === "held" ? "held" : what === "pending" ? "pending" : "sent";
      batch.run(id, r.account_id, r.day, iso(used), r.calls, state, state === "sent" ? 1 : 6, state === "sent" ? null : "timed out waiting for the meter", iso(what === "pending" ? T + 3_600_000 : sent), iso(what === "pending" ? T - 3_600_000 : sent), iso(sent), state === "sent" ? iso(sent) : null);
      if (state === "sent" && what !== "missing") event.run(id, r.account_id, r.calls, iso(used), iso(sent));
      if (what === "doubled") event.run(`mtr_${hex(32)}`, r.account_id, r.calls, iso(used), iso(T - 5 * 3_600_000));
      if (what === "old_double") event.run(`mtr_${hex(32)}`, r.account_id, r.calls, iso(used), iso(T - 3 * DAY));
    }
  })();
}
