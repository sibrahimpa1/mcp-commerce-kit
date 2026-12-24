import { loadConfig } from "./config.js";
import { openDb, prune } from "./db.js";
import { createApp } from "./app.js";
import { flushUsage } from "./billing/stripe.js";
import { foldOldUsage, recoverUsage } from "./billing/metering.js";
import { advanceDue } from "./billing/subscriptions.js";
import { pruneRequests } from "./console/requests.js";
import { seedIfEmpty } from "./gtm/seed.js";

const cfg = loadConfig();
const db = openDb(cfg.databasePath);
recoverUsage(db);
if (cfg.seedOnBoot) {
  const seeded = seedIfEmpty(db);
  if (seeded) console.log(`[seed] synthetic GTM dataset: ${seeded.accounts} accounts, ${seeded.partners} partners`);
}
const { app, billing, state } = createApp(cfg, db);

let working: Promise<unknown> = Promise.resolve();
const tick = () => {
  for (const [name, job] of [["lifecycle", () => advanceDue(db, cfg.demoBilling)], ["prune", () => { prune(db); pruneRequests(db); foldOldUsage(db); }]] as const) {
    try { job(); } catch (e) { console.error(`[${name}]`, (e as Error).message); }
  }
  working = flushUsage(db, billing).catch((e) => console.error("[usage] flush failed:", e.message));
};
tick();
const timer = setInterval(tick, 60_000);

const server = app.listen(cfg.port, cfg.host, () => {
  console.log(`Wattle MCP server on ${cfg.publicUrl}`);
  console.log(`  MCP endpoint   ${cfg.mcpUrl}`);
  console.log(`  Billing        ${billing.mode === "demo" ? "demo (no Stripe key, simulated checkout)" : "Stripe TEST mode"}`);
  console.log(`  Console        ${cfg.dashboardDir ? cfg.publicUrl : "run the dashboard dev server (npm run dev in ../dashboard)"}`);
});
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;

/** Stop taking requests, let the open ones and the current flush finish, then close the database. */
function shutdown(signal: string) {
  if (state.stopping) return;
  state.stopping = true;
  console.log(`[server] ${signal}, shutting down`);
  clearInterval(timer);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(async () => {
    await working;
    db.close();
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
