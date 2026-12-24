/**
 * Create the Stripe TEST-mode catalogue for Wattle: products, AUD prices
 * (GST-inclusive), a 10% inclusive GST tax rate, and a Billing Meter with
 * graduated metered prices. Prints the IDs to paste into .env.
 *
 *   STRIPE_SECRET_KEY=sk_test_... npm run stripe:setup
 */
import Stripe from "stripe";
import { PLANS } from "../src/billing/plans.js";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!/^(sk|rk)_test_/.test(key)) {
  console.error("Refusing to run: STRIPE_SECRET_KEY must be a test-mode key (sk_test_…).");
  process.exit(1);
}
const stripe = new Stripe(key);
const EVENT = process.env.STRIPE_METER_EVENT_NAME ?? "wattle_tool_calls";

const meters = await stripe.billing.meters.list({ limit: 100 });
const meter =
  meters.data.find((m) => m.event_name === EVENT && m.status === "active") ??
  (await stripe.billing.meters.create({
    display_name: "Wattle tool calls",
    event_name: EVENT,
    default_aggregation: { formula: "sum" },
    customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" },
    value_settings: { event_payload_key: "value" },
  }));

const gst = await stripe.taxRates.create({
  display_name: "GST",
  description: "Australian GST 10% (inclusive)",
  jurisdiction: "AU",
  country: "AU",
  percentage: 10,
  inclusive: true,
  tax_type: "gst",
});

const env: Record<string, string> = { STRIPE_TAX_RATE_GST: gst.id, STRIPE_METER_EVENT_NAME: EVENT, STRIPE_METER_ID: meter.id };
for (const plan of [PLANS.pro, PLANS.business]) {
  const product = await stripe.products.create({ name: `Wattle ${plan.name}`, description: plan.pitch, metadata: { plan: plan.id } });
  const base = await stripe.prices.create({
    product: product.id, currency: "aud", unit_amount: plan.monthlyCents, tax_behavior: "inclusive",
    recurring: { interval: "month" }, metadata: { plan: plan.id, kind: "base" },
  });
  const usage = await stripe.prices.create({
    product: product.id, currency: "aud", tax_behavior: "inclusive", billing_scheme: "tiered", tiers_mode: "graduated",
    recurring: { interval: "month", usage_type: "metered", meter: meter.id },
    tiers: [
      { up_to: plan.includedCalls, unit_amount_decimal: Stripe.Decimal.from("0") },
      { up_to: "inf", unit_amount_decimal: Stripe.Decimal.from(String(plan.overageCentsPerCall)) },
    ],
    metadata: { plan: plan.id, kind: "usage" },
  });
  env[`STRIPE_PRICE_${plan.id.toUpperCase()}`] = base.id;
  env[`STRIPE_PRICE_${plan.id.toUpperCase()}_USAGE`] = usage.id;
}
console.log("\n# Add to .env\n" + Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
