import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { createApp } from "./app.js";
import { flushUsage } from "./billing/stripe.js";
import { seedIfEmpty } from "./gtm/seed.js";

const cfg = loadConfig();
const db = openDb(cfg.databasePath);
if (cfg.seedOnBoot) {
  const seeded = seedIfEmpty(db);
  if (seeded) console.log(`[seed] synthetic GTM dataset: ${seeded.accounts} accounts, ${seeded.partners} partners`);
}
const { app, billing } = createApp(cfg, db);

// Report metered usage once a minute. Stripe aggregates meter events per billing period.
const timer = setInterval(() => {
  flushUsage(db, billing).catch((e) => console.error("[usage] flush failed:", e.message));
}, 60_000);
timer.unref();

app.listen(cfg.port, "0.0.0.0", () => {
  console.log(`Wattle MCP server on ${cfg.publicUrl}`);
  console.log(`  MCP endpoint   ${cfg.mcpUrl}`);
  console.log(`  Billing        ${billing.mode === "demo" ? "demo (no Stripe key, simulated checkout)" : "Stripe TEST mode"}`);
  console.log(`  GTM dashboard  ${cfg.dashboardDir ? cfg.publicUrl : "run the dashboard dev server (npm run dev in ../dashboard)"}`);
});
