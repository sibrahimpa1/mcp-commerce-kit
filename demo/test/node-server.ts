/** The server as it runs on Node, with real Express, SQLite and Stripe helpers, seeded for a given moment. Started by contract.test.ts. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../../server/src/config.js";
import { openDb } from "../../server/src/db.js";
import { createApp } from "../../server/src/app.js";
import { seedIfEmpty } from "../../server/src/gtm/seed.js";
import { recoverUsage } from "../../server/src/billing/metering.js";
import { runJobs } from "../../server/src/jobs.js";

const server = createServer();
server.listen(0, "127.0.0.1", async () => {
  const port = (server.address() as AddressInfo).port;
  const cfg = loadConfig({ PORT: String(port), PUBLIC_URL: process.env.PUBLIC_URL });
  const db = openDb(":memory:");
  recoverUsage(db);
  seedIfEmpty(db, new Date(Number(process.env.SEED_AT)));
  const { app, billing } = createApp(cfg, db);
  await runJobs(cfg, db, billing);
  server.on("request", app);
  console.log(`port=${port}`);
});
