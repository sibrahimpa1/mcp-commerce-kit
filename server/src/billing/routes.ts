import express, { Router } from "express";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import { callsUsed, compedBetween, getAccount, usageWindow, type Account } from "../accounts.js";
import { PLANS, exGst, type PlanId } from "./plans.js";
import { resolveAccess, rulesFor, spentCents, verifyLimitLink, verifyUpgradeLink } from "./entitlements.js";
import { Refused, setSpendLimit } from "./subscriptions.js";
import { DemoBilling, hasLiveSubscription, receiveWebhook, signPayload, type BillingProvider } from "./stripe.js";
import { rateLimit, sameOriginOnly } from "../http.js";
import { dollarsToCents, fmtAud } from "../domain/gst.js";
import { esc, page } from "../web/page.js";
import { brandFor, resellerOf } from "../partners/partners.js";
import { checkoutEvents, covers, quote, settle, type Quote } from "./checkout.js";

export function billingRouter(cfg: Config, db: DB, billing: BillingProvider): Router {
  const r = Router();

  /** Why this account can't buy the plan through a link, as a page. */
  function refusal(acct: Account, plan: PlanId): string | null {
    const opts = { brand: brandFor(db, acct) };
    const seller = resellerOf(db, acct);
    if (seller) return page("Ask your provider", `<h1>${esc(seller)} manages your plan</h1><p>Ask them to change it. Nothing to pay here.</p>`, opts);
    if (acct.test_clock) return page("Test clock", "<h1>This account runs on a test clock</h1><p>Reset the clock first, then open the link again.</p>", opts);
    // With Stripe, its portal also handles a move to a smaller plan.
    const has = billing.mode === "demo" ? covers(acct, plan) : hasLiveSubscription(acct) && acct.status === "active" && acct.plan === plan;
    return has ? page("Already active", `<h1>You already have ${esc(PLANS[acct.plan].name)}</h1><p>${acct.plan === plan ? "" : `It includes everything in ${esc(PLANS[plan].name)}. `}Nothing to pay.</p>`, opts) : null;
  }

  // Stripe needs the exact raw bytes to verify the signature, so this route
  // must see the body before any JSON parser does.
  r.post("/billing/webhook", rateLimit(600), express.raw({ type: "application/json", limit: "512kb" }), (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const d = receiveWebhook(db, body, req.header("stripe-signature"), cfg.stripeWebhookSecret);
    if (d.outcome === "rejected") res.status(400).json({ error: d.detail });
    else if (d.outcome === "failed") res.status(500).json({ error: "not applied, send it again" }); // Stripe retries on 5xx
    else res.json({ received: true, result: d.outcome });
  });

  r.use("/billing", rateLimit(120), sameOriginOnly);

  // One-click link handed out inside an upgrade tool result.
  r.get("/billing/upgrade", async (req, res) => {
    const link = verifyUpgradeLink(cfg.linkSecret, String(req.query.t ?? ""));
    const acct = link && getAccount(db, link.accountId);
    if (!link || !acct) {
      res.status(400).send(page("Link expired", `<h1>This link has expired</h1><p>Ask your assistant for a new upgrade link.</p>`));
      return;
    }
    const no = refusal(acct, link.plan);
    if (no) { res.send(no); return; }
    try {
      const { url } = await billing.createCheckout(acct, link.plan);
      res.redirect(303, url);
    } catch (e) {
      res.status(502).send(page("Checkout unavailable", `<h1>Checkout is unavailable</h1><p>Try the link again in a few minutes. You have not been charged.</p>`));
      console.error("[billing] checkout failed:", (e as Error).message);
    }
  });

  // --- Spend limit: the one change an assistant can't make for its user.
  const MAX_LIMIT = 10_000;
  function limitPage(acct: Account, token: string, o: { to?: number; typed?: string; error?: string } = {}) {
    const access = resolveAccess(acct, rulesFor(db, acct.id)), { start, end } = usageWindow(acct);
    const now = acct.spend_limit_cents ?? null;
    const spent = spentCents(access, callsUsed(db, acct), compedBetween(db, acct.id, start, end));
    const t = `<input type="hidden" name="t" value="${esc(token)}">`;
    return page("Spend limit", `<h1>Limit for extra calls</h1>
      <p>Calls stop when they would cost more than this in one billing period.</p>
      <table>
        ${access.billedPlan === "free" ? "" : `<tr><td>Spent, until ${esc(end.toISOString().slice(0, 10))}</td><td>${fmtAud(spent)}</td></tr>`}
        <tr class="total"><td>Limit now</td><td>${now === null ? "None" : fmtAud(now)}</td></tr>
      </table>
      <form method="post" action="/billing/limit">${t}
        <label for="limit">New limit, A$</label><input id="limit" name="limit" inputmode="decimal" autocomplete="off" required maxlength="9" value="${esc(o.typed ?? (o.to === undefined ? "" : (o.to / 100).toFixed(2)))}"${o.error ? ' aria-describedby="error" aria-invalid="true"' : ""}>
        ${o.error ? `<p id="error" class="warn" role="alert">${esc(o.error)}</p>` : ""}
        <button type="submit">Save limit</button>
      </form>
      ${now === null ? "" : `<form method="post" action="/billing/limit">${t}<input type="hidden" name="remove" value="1"><button type="submit" class="quiet">Remove the limit</button></form>`}`, { brand: brandFor(db, acct) });
  }
  const linked = (token: unknown) => { const l = verifyLimitLink(cfg.linkSecret, String(token ?? "")); return l && getAccount(db, l.accountId); };
  const expired = () => page("Link expired", "<h1>This link has expired</h1><p>Ask your assistant for a new one.</p>");

  r.get("/billing/limit", (req, res) => {
    const acct = linked(req.query.t);
    if (!acct) { res.status(400).send(expired()); return; }
    const to = Number(req.query.to ?? NaN);
    res.send(limitPage(acct, String(req.query.t), { to: Number.isInteger(to) && to >= 0 && to <= MAX_LIMIT * 100 ? to : undefined }));
  });
  r.post("/billing/limit", express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const acct = linked(b.t);
    if (!acct) { res.status(400).send(expired()); return; }
    const typed = String(b.limit ?? "").replace(/^\s*A?\$|\s/g, "");
    const cents = b.remove ? null : dollarsToCents(Number(typed));
    if (cents !== null && (!/^\d+(\.\d{1,2})?$/.test(typed) || cents > MAX_LIMIT * 100)) { res.status(400).send(limitPage(acct, String(b.t), { typed: String(b.limit ?? "").slice(0, 9), error: `Enter an amount from 0 to ${MAX_LIMIT.toLocaleString("en-AU")}.` })); return; }
    try {
      // Saving the limit it already has is not an error for the customer.
      if (cents !== (acct.spend_limit_cents ?? null)) setSpendLimit(db, acct.id, undefined, cents, "customer");
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      res.status(409).send(page("Spend limit", `<h1>${esc(e.message)}</h1>`, { brand: brandFor(db, acct) }));
      return;
    }
    res.send(page("Saved", `<h1>${cents === null ? "Limit removed" : `Extra calls stop at ${fmtAud(cents)}`}</h1><p>Go back to your chat and carry on.</p>`, { brand: brandFor(db, acct) }));
  });

  interface Session { id: string; account_id: string; plan: PlanId; status: "open" | "complete" }
  const session = (id: unknown) => db.prepare("SELECT * FROM checkout_sessions WHERE id = ?").get(String(id)) as Session | undefined;
  const missing = () => page("Not found", "<h1>Checkout session not found</h1>");

  function checkoutPage(s: Session, acct: Account, q: Quote) {
    const plan = PLANS[q.plan], brand = brandFor(db, acct), net = exGst(q.totalCents);
    const title = q.kind === "overdue" ? "Pay your overdue invoice" : q.kind === "change" ? `Move to ${plan.name}` : `${brand} ${plan.name}`;
    return page(
      "Checkout",
      `<h1>${esc(title)}</h1>
       <p>${plan.includedCalls.toLocaleString("en-AU")} calls a month, then ${plan.overageCentsPerCall}¢ each${acct.spend_limit_cents == null ? "" : `, up to ${fmtAud(acct.spend_limit_cents)}`}</p>
       <table>
         ${q.kind === "start" && q.lines.length === 1 ? `<tr><td>${esc(plan.name)} plan, monthly</td><td>${fmtAud(net)}</td></tr>` : q.lines.map((l) => `<tr><td>${esc(l.label)}</td><td>${fmtAud(l.cents)}</td></tr>`).join("\n         ")}
         <tr><td>${q.kind === "start" && q.lines.length === 1 ? "GST (10%)" : "Includes GST"}</td><td>${fmtAud(q.totalCents - net)}</td></tr>
         <tr class="total"><td>${q.kind === "start" ? "Total per month (AUD)" : "Due now (AUD)"}</td><td>${fmtAud(q.totalCents)}</td></tr>
       </table>
       ${q.kind === "change" ? `<p>From ${esc(usageWindow(acct).end.toISOString().slice(0, 10))}: ${fmtAud(plan.monthlyCents)} a month</p>` : ""}
       <form method="post" action="/billing/demo-checkout/${esc(s.id)}/pay">
         <input type="hidden" name="kind" value="${q.kind}">
         <label for="email">Billing email</label><input id="email" value="${esc(acct.email)}" disabled>
         <button type="submit">Pay ${fmtAud(q.totalCents)}</button>
       </form>
       <p class="note">Demo checkout. No card, no real payment.</p>`,
      { brand },
    );
  }

  r.get("/billing/demo-checkout/:id", (req, res) => {
    const s = session(req.params.id);
    if (!s) { res.status(404).send(missing()); return; }
    const acct = getAccount(db, s.account_id)!;
    if (s.status === "complete") { res.send(page("Paid", "<h1>This is paid</h1><p>Go back to your chat and carry on.</p>", { brand: brandFor(db, acct) })); return; }
    const no = refusal(acct, s.plan);
    res.send(no ?? checkoutPage(s, acct, quote(db, acct, s.plan)!));
  });

  r.post("/billing/demo-checkout/:id/pay", express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    if (!(billing instanceof DemoBilling)) { res.status(404).end(); return; }
    // One transaction: the session is claimed, what it sells is worked out again, and the payment applies, or none of it.
    const refused = db.transaction((): { status: number; html: string } | null => {
      const s = session(req.params.id);
      if (!s) return { status: 404, html: missing() };
      if (s.status === "complete") return null; // a double click or a replayed form pays once
      const acct = getAccount(db, s.account_id)!;
      const no = refusal(acct, s.plan);
      if (no) return { status: 409, html: no };
      const q = quote(db, acct, s.plan)!;
      const seen = (req.body as { kind?: string } | undefined)?.kind;
      if (seen !== undefined && seen !== q.kind) return { status: 409, html: checkoutPage(s, acct, q) }; // the amount changed since the page was opened
      db.prepare("UPDATE checkout_sessions SET status = 'complete' WHERE id = ?").run(s.id);
      settle(db, acct, q);
      for (const ev of checkoutEvents(s.id, acct, q)) {
        const payload = JSON.stringify(ev);
        // Same path as a real Stripe delivery: sign, verify, apply, record.
        const d = receiveWebhook(db, payload, signPayload(payload, cfg.stripeWebhookSecret), cfg.stripeWebhookSecret, "demo");
        if (d.outcome === "failed") throw new Error("payment not applied");
      }
      return null;
    })();
    if (refused) res.status(refused.status).send(refused.html);
    else res.redirect(303, "/billing/success");
  });

  r.get("/billing/success", (_req, res) => {
    res.send(
      page(
        "You're upgraded",
        `<h1>You're upgraded</h1><p>Go back to your chat and carry on. No need to reconnect.</p>`,
      ),
    );
  });

  r.get("/billing/cancelled", (_req, res) => {
    res.send(page("Checkout cancelled", `<h1>No charge made</h1><p>You're still on your current plan.</p>`));
  });

  return r;
}
