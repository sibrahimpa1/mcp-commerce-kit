/**
 * The server, running without Node: the same config, database schema, seed,
 * routes and jobs as `server/src/index.ts`, on SQLite in WebAssembly. Nothing
 * here decides anything about plans, billing or access.
 */
import type { SqlJsStatic } from "sql.js";
import { loadConfig, type Config } from "../../../server/src/config";
import { openDb, type DB } from "../../../server/src/db";
import { createApp } from "../../../server/src/app";
import { recoverUsage } from "../../../server/src/billing/metering";
import { seedIfEmpty } from "../../../server/src/gtm/seed";
import { runJobs } from "../../../server/src/jobs";
import { Buffer } from "../shims/buffer";
import { Req, type AppShim } from "../shims/express";
import { files } from "../shims/node";
import { DatabaseSync, useSqlite } from "../shims/sqlite";
import { PUBLIC_URL } from "./address";

export interface Call { method: string; url: string; headers: Record<string, string>; body?: Uint8Array }
/** The signing secrets are kept with the database, so links and deliveries survive a reload. */
export interface State { file: Uint8Array; env: Record<string, string>; madeAt: number }

(globalThis as { setImmediate?: unknown }).setImmediate ??= (fn: () => void) => setTimeout(fn, 0);

// The address is http://localhost, which the MCP package warns about. Nothing listens there in the demo.
const warn = console.warn;
console.warn = (...a: unknown[]) => { if (!String(a[0]).startsWith("dangerouslyAllowInsecureIssuerUrl")) warn(...a); };

const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex");

export class Demo {
  readonly madeAt: number;
  readonly cfg: Config;
  readonly db: DB;
  private env: Record<string, string>;
  private app: AppShim;
  private billing: ReturnType<typeof createApp>["billing"];
  private sqlite: DatabaseSync;
  private seen = 0;

  constructor(engine: SqlJsStatic, saved?: State, now = new Date()) {
    this.env = saved?.env ?? { PUBLIC_URL, LINK_SIGNING_SECRET: secret(), STRIPE_WEBHOOK_SECRET: `whsec_${secret()}` };
    this.madeAt = saved?.madeAt ?? now.getTime();
    this.cfg = loadConfig(this.env);
    useSqlite(engine, saved?.file);
    this.db = openDb(":memory:");
    this.sqlite = DatabaseSync.current!;
    recoverUsage(this.db);
    seedIfEmpty(this.db, now);
    const { app, billing } = createApp(this.cfg, this.db);
    this.app = app as unknown as AppShim;
    this.billing = billing;
    this.seen = saved ? this.writes() : 0;
  }

  /** The invoice view is large and only needed once a tool is called. */
  async fetch(c: Call): Promise<Response> {
    if (c.url.startsWith("/mcp") || c.url === "/api/console/call") if (!files.size) files.set("dist-ui/invoice.html", (await import("../../../server/dist-ui/invoice.html?raw")).default);
    const host = new URL(this.cfg.publicUrl).host;
    return this.app.fetch(new Req(c.method, c.url, { ...c.headers, host }, c.body ?? new Uint8Array()));
  }

  /** What the server does every minute. */
  jobs() { return runJobs(this.cfg, this.db, this.billing); }

  private writes() { return this.sqlite.number("SELECT total_changes()"); }
  changed() { return this.writes() !== this.seen; }
  save(): State {
    const file = this.sqlite.save();
    this.seen = this.writes();
    return { file, env: this.env, madeAt: this.madeAt };
  }
  close() { this.db.close(); }
}

/** The console's test call goes to the server's own address. That is this app; nothing else is reachable. */
export function answerOwnCalls(demo: () => Demo) {
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/mcp") throw new TypeError("The demo makes no network calls");
    return demo().fetch({ method: req.method, url: url.pathname + url.search, headers: Object.fromEntries(req.headers), body: new Uint8Array(await req.arrayBuffer()) });
  };
}
