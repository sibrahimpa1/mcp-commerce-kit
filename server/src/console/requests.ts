import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { nowIso, type DB } from "../db.js";
import type { Account } from "../accounts.js";
import type { Decision, Rule } from "../billing/entitlements.js";
import type { Feature } from "../billing/plans.js";

/**
 * Request log for /mcp. Each row keeps the entitlement decision together with
 * the inputs it was made from, so the inspector can explain it later and
 * answer "what if" by running the same function again.
 */
export interface Trace {
  feature: Feature;
  used: number;
  /** Of those, paid for by a plan at no charge. */
  comped?: number;
  trialUsed: boolean;
  /** The account's own time, which differs from the wall clock under a test clock. */
  at: string;
  decision: Decision;
  account: Pick<Account, "plan" | "status" | "period_start" | "period_end" | "trial_ends_at" | "grace_ends_at" | "anchor_day" | "test_clock" | "spend_limit_cents">;
  rules: Rule[];
}

const current = new AsyncLocalStorage<{ trace?: Trace }>();

export function traceDecision(t: { account: Account; rules: Rule[] } & Omit<Trace, "account" | "rules">) {
  const store = current.getStore();
  if (!store) return;
  const { plan, status, period_start, period_end, trial_ends_at, grace_ends_at, anchor_day, test_clock, spend_limit_cents } = t.account;
  store.trace = {
    feature: t.feature, used: t.used, comped: t.comped, trialUsed: t.trialUsed, at: t.at, decision: t.decision,
    account: { plan, status, period_start, period_end, trial_ends_at, grace_ends_at, anchor_day, test_clock, spend_limit_cents },
    rules: t.rules.filter((r) => !r.revoked_at),
  };
}

/** Values that say nothing about the customer's business. Everything else is stored as its type only. */
const PLAIN = new Set(["mode", "dueInDays", "invoiceId", "gstFree", "priceIncludesGst", "kind", "category", "plan"]);

export function redact(value: unknown, key = "", depth = 0): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (PLAIN.has(key) && (typeof value === "number" || (typeof value === "string" && value.length <= 40))) return value;
  if (typeof value === "string") return `string(${value.length})`;
  if (typeof value === "number") return "number";
  if (depth >= 4) return "…";
  if (Array.isArray(value)) return value.length ? [redact(value[0], key, depth + 1), ...(value.length > 1 ? [`${value.length - 1} more`] : [])] : [];
  if (typeof value === "object") return Object.fromEntries(Object.entries(value as object).slice(0, 20).map(([k, v]) => [k.slice(0, 40), redact(v, k, depth + 1)]));
  return typeof value;
}

type Auth = { clientId?: string; extra?: { accountId?: string; grantId?: string } };
const KNOWN = /^[a-z][a-zA-Z/_-]{0,60}$/;

export function requestLog(db: DB): RequestHandler {
  const ins = db.prepare(
    "INSERT INTO request_log (at, account_id, client_id, grant_id, method, tool, outcome, status, duration_ms, args, trace) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST") return next();
    const started = performance.now();
    const at = nowIso();
    const store: { trace?: Trace } = {};
    let failed = false;
    // The body says whether the tool itself failed; the HTTP status is 200 either way.
    for (const fn of ["write", "end"] as const) {
      const orig = res[fn].bind(res) as (...a: unknown[]) => unknown;
      (res as unknown as Record<string, unknown>)[fn] = (chunk: unknown, ...rest: unknown[]) => {
        if (chunk && !failed && typeof chunk !== "function") failed = /"isError":\s*true|"error":\s*\{\s*"code"/.test(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("latin1"));
        return orig(chunk, ...rest);
      };
    }
    res.on("finish", () => {
      const auth = (req as { auth?: Auth }).auth;
      const body = (req.body ?? {}) as { method?: unknown; params?: { name?: unknown; arguments?: unknown } };
      const method = typeof body.method === "string" && KNOWN.test(body.method) ? body.method : "unknown";
      const tool = method === "tools/call" && typeof body.params?.name === "string" && KNOWN.test(body.params.name) ? body.params.name : null;
      const d = store.trace?.decision;
      const outcome =
        res.statusCode === 401 || res.statusCode === 403 ? "denied"
        : d && !d.allowed ? (d.reason === "quota" || d.reason === "budget" ? d.reason : "gated")
        : res.statusCode >= 400 || failed ? "error"
        : "ok";
      try {
        ins.run(
          at, auth?.extra?.accountId ?? null, auth?.clientId ?? null, auth?.extra?.grantId ?? null, outcome === "denied" && !auth ? "unauthenticated" : method, tool,
          outcome, res.statusCode, Math.round((performance.now() - started) * 10) / 10,
          tool ? JSON.stringify(redact(body.params?.arguments ?? {})).slice(0, 4000) : null, store.trace ? JSON.stringify(store.trace) : null,
        );
      } catch (e) {
        console.error("[requests]", (e as Error).message); // logging must never fail a call
      }
    });
    current.run(store, next);
  };
}

export function pruneRequests(db: DB, now = Date.now()) {
  db.prepare("DELETE FROM request_log WHERE at < ?").run(new Date(now - 14 * 86_400_000).toISOString());
  db.prepare("DELETE FROM request_log WHERE id <= (SELECT MAX(id) FROM request_log) - 50000").run();
}
