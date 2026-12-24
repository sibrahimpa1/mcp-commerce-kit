import express, { Router } from "express";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import { getAccount } from "../accounts.js";
import { PLANS, exGst, type PlanId } from "./plans.js";
import { verifyUpgradeLink } from "./entitlements.js";
import { DemoBilling, hasLiveSubscription, receiveWebhook, signPayload, type BillingProvider } from "./stripe.js";
import { rateLimit, sameOriginOnly } from "../http.js";
import { fmtAud } from "../domain/gst.js";
import { esc, page } from "../web/page.js";
import { brandFor } from "../partners/partners.js";

export function billingRouter(cfg: Config, db: DB, billing: BillingProvider): Router {
  const r = Router();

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
    if (hasLiveSubscription(acct) && acct.plan === link.plan) {
      res.send(page("Already active", `<h1>You already have ${esc(PLANS[acct.plan].name)}</h1><p>Nothing to pay.</p>`, { brand: brandFor(db, acct) }));
      return;
    }
    try {
      const { url } = await billing.createCheckout(acct, link.plan);
      res.redirect(303, url);
    } catch (e) {
      res.status(502).send(page("Checkout unavailable", `<h1>Checkout is unavailable</h1><p>Try the link again in a few minutes. You have not been charged.</p>`));
      console.error("[billing] checkout failed:", (e as Error).message);
    }
  });

  r.get("/billing/demo-checkout/:id", (req, res) => {
    const s = db.prepare("SELECT * FROM checkout_sessions WHERE id = ?").get(req.params.id) as
      | { id: string; account_id: string; plan: PlanId; status: string }
      | undefined;
    if (!s) { res.status(404).send(page("Not found", "<h1>Checkout session not found</h1>")); return; }
    const acct = getAccount(db, s.account_id)!;
    const plan = PLANS[s.plan];
    const net = exGst(plan.monthlyCents);
    res.send(
      page(
        "Checkout",
        `<h1>Wattle ${esc(plan.name)}</h1>
         <p>${plan.includedCalls.toLocaleString("en-AU")} calls a month, then ${plan.overageCentsPerCall}¢ each</p>
         <table>
           <tr><td>${esc(plan.name)} plan, monthly</td><td>${fmtAud(net)}</td></tr>
           <tr><td>GST (10%)</td><td>${fmtAud(plan.monthlyCents - net)}</td></tr>
           <tr class="total"><td>Total per month (AUD)</td><td>${fmtAud(plan.monthlyCents)}</td></tr>
         </table>
         <form method="post" action="/billing/demo-checkout/${esc(s.id)}/pay">
           <label for="email">Billing email</label><input id="email" value="${esc(acct.email)}" disabled>
           <label for="abn">ABN <span class="opt">optional</span></label><input id="abn" name="abn" maxlength="14" inputmode="numeric">
           <button type="submit"${s.status === "complete" ? " disabled" : ""}>${s.status === "complete" ? "Paid" : `Pay ${fmtAud(plan.monthlyCents)}`}</button>
         </form>
         <p class="note">Demo checkout. No card, no real payment.</p>`,
        { brand: brandFor(db, acct) },
      ),
    );
  });

  r.post("/billing/demo-checkout/:id/pay", (req, res) => {
    if (!(billing instanceof DemoBilling)) { res.status(404).end(); return; }
    const id = String(req.params.id);
    // Claim the session first: a double click or a replayed form pays once.
    const claimed = db.prepare("UPDATE checkout_sessions SET status = 'complete' WHERE id = ? AND status = 'open'").run(id);
    if (Number(claimed.changes) > 0) {
      for (const ev of billing.completedCheckoutEvents(id)) {
        const payload = JSON.stringify(ev);
        // Same path as a real Stripe delivery: sign, verify, apply, record.
        receiveWebhook(db, payload, signPayload(payload, cfg.stripeWebhookSecret), cfg.stripeWebhookSecret, "demo");
      }
    } else if (!db.prepare("SELECT 1 FROM checkout_sessions WHERE id = ?").get(id)) {
      res.status(404).send(page("Not found", "<h1>Checkout session not found</h1>"));
      return;
    }
    res.redirect(303, "/billing/success");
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
