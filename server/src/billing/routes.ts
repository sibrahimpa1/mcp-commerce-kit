import express, { Router } from "express";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import { getAccount } from "../accounts.js";
import { PLANS, exGst, type PlanId } from "./plans.js";
import { verifyUpgradeLink } from "./entitlements.js";
import { applyStripeEvent, signPayload, verifyWebhook, DemoBilling, type BillingProvider } from "./stripe.js";
import { fmtAud } from "../domain/gst.js";
import { esc, page } from "../web/page.js";
import { brandFor } from "../partners/partners.js";

export function billingRouter(cfg: Config, db: DB, billing: BillingProvider): Router {
  const r = Router();

  // Stripe needs the exact raw bytes to verify the signature, so this route
  // must see the body before any JSON parser does.
  r.post("/billing/webhook", express.raw({ type: "application/json" }), (req, res) => {
    try {
      const event = verifyWebhook(req.body as Buffer, req.header("stripe-signature"), cfg.stripeWebhookSecret);
      res.json({ received: true, result: applyStripeEvent(db, event) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // One-click link handed out inside an upgrade tool result.
  r.get("/billing/upgrade", async (req, res) => {
    const link = verifyUpgradeLink(cfg.linkSecret, String(req.query.t ?? ""));
    const acct = link && getAccount(db, link.accountId);
    if (!link || !acct) {
      res.status(400).send(page("Link expired", `<h1>This upgrade link has expired</h1><p>Ask Claude for a new one: say “upgrade my Wattle plan”.</p>`));
      return;
    }
    try {
      const { url } = await billing.createCheckout(acct, link.plan);
      res.redirect(303, url);
    } catch (e) {
      res.status(502).send(page("Checkout unavailable", `<h1>Checkout is unavailable</h1><p class="warn">${esc((e as Error).message)}</p>`));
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
        `<span class="pill">Demo checkout · no real payment</span>
         <h1 style="margin-top:12px">Subscribe to ${esc(plan.name)}</h1>
         <p>${esc(plan.pitch)}</p>
         <table>
           <tr><td>${esc(plan.name)} plan, monthly</td><td>${fmtAud(net)}</td></tr>
           <tr><td>GST (10%)</td><td>${fmtAud(plan.monthlyCents - net)}</td></tr>
           <tr class="total"><td>Total per month (AUD)</td><td>${fmtAud(plan.monthlyCents)}</td></tr>
         </table>
         <p class="note">Plus ${plan.overageCentsPerCall}¢ per tool call above ${plan.includedCalls.toLocaleString("en-AU")} calls a month. A tax invoice with our ABN is emailed each month.</p>
         <form method="post" action="/billing/demo-checkout/${esc(s.id)}/pay">
           <label for="email">Billing email</label><input id="email" value="${esc(acct.email)}" disabled>
           <label for="abn">Your ABN (optional, shown on the tax invoice)</label><input id="abn" name="abn" placeholder="51 824 753 556">
           <button type="submit">${s.status === "complete" ? "Already paid" : `Pay ${fmtAud(plan.monthlyCents)} (test)`}</button>
         </form>
         <p class="note">Demo mode: this page stands in for Stripe Checkout. Paying emits signed <code>checkout.session.completed</code> and <code>invoice.paid</code> events through the real webhook verifier.</p>`,
        { brand: brandFor(db, acct) },
      ),
    );
  });

  r.post("/billing/demo-checkout/:id/pay", (req, res) => {
    if (!(billing instanceof DemoBilling)) { res.status(404).end(); return; }
    const events = billing.completedCheckoutEvents(String(req.params.id));
    for (const ev of events) {
      const payload = JSON.stringify(ev);
      // Same path as a real Stripe delivery: sign, verify, apply.
      const verified = verifyWebhook(payload, signPayload(payload, cfg.stripeWebhookSecret), cfg.stripeWebhookSecret);
      applyStripeEvent(db, verified);
    }
    db.prepare("UPDATE checkout_sessions SET status = 'complete' WHERE id = ?").run(req.params.id);
    res.redirect(303, "/billing/success");
  });

  r.get("/billing/success", (_req, res) => {
    res.send(
      page(
        "You're upgraded",
        `<h1>You're upgraded ✓</h1><p>Your plan is active now. Go back to Claude and carry on: the tool you tried will work this time, no reconnect needed.</p>
         <p class="note">Entitlements are checked on every tool call, so there is nothing to refresh.</p>`,
      ),
    );
  });

  r.get("/billing/cancelled", (_req, res) => {
    res.send(page("Checkout cancelled", `<h1>No charge made</h1><p>You're still on your current plan. You can upgrade any time from Claude.</p>`));
  });

  return r;
}
