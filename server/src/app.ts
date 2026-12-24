import express, { type Express } from "express";
import cors from "cors";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  getOAuthProtectedResourceMetadataUrl,
  hostHeaderValidation,
  mcpAuthMetadataRouter,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { errorHandler, rateLimit, securityHeaders } from "./http.js";
import type { Config } from "./config.js";
import type { DB } from "./db.js";
import { authServerRouter, oauthMetadata, accountFromAuth, DEFAULT_SCOPE, WattleTokenVerifier } from "./oauth/authServer.js";
import { buildMcpServer } from "./mcp/server.js";
import { billingRouter } from "./billing/routes.js";
import { createBilling, type BillingProvider } from "./billing/stripe.js";
import { partnerRouter } from "./partners/partners.js";
import { gtmRouter } from "./gtm/routes.js";
import { requestLog } from "./console/requests.js";
import { consoleRouter } from "./console/routes.js";

export interface App {
  app: Express;
  billing: BillingProvider;
  /** Set `stopping` before closing: /readyz turns 503 so a load balancer drains first. */
  state: { stopping: boolean };
}

export function createApp(cfg: Config, db: DB): App {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", cfg.trustProxy);
  app.use(securityHeaders(cfg));

  // DNS-rebinding protection: only answer for hostnames we serve.
  const hosts = cfg.allowedHosts ?? [new URL(cfg.publicUrl).hostname, "localhost", "127.0.0.1"];
  app.use(hostHeaderValidation(hosts));

  const billing = createBilling(cfg, db);
  const state = { stopping: false };
  const mcpUrl = new URL(cfg.mcpUrl);

  // --- Discovery: RFC 9728 protected resource metadata + RFC 8414 AS metadata.
  app.use(
    mcpAuthMetadataRouter({
      oauthMetadata: oauthMetadata(cfg),
      resourceServerUrl: mcpUrl,
      resourceName: "Wattle Business Tools",
      scopesSupported: [DEFAULT_SCOPE],
      serviceDocumentationUrl: new URL(`${cfg.publicUrl}/docs`),
      dangerouslyAllowInsecureIssuerUrl: cfg.publicUrl.startsWith("http://"),
    }),
  );

  app.use(authServerRouter(cfg, db));
  app.use(billingRouter(cfg, db, billing)); // before any JSON parser: the webhook needs the raw body
  app.use(partnerRouter(cfg, db));
  app.use(consoleRouter(cfg, db, billing));
  app.use(gtmRouter(cfg, db, billing));

  // --- The MCP endpoint (Streamable HTTP), stateless, one server per request.
  const handler = createMcpHandler(({ authInfo }) => buildMcpServer(cfg, db, accountFromAuth(db, authInfo), authInfo?.scopes), {
    onerror: (e) => console.error("[mcp]", e.message),
  });
  const node = toNodeHandler(handler);
  const bearer = requireBearerAuth({
    verifier: new WattleTokenVerifier(db),
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    expectedResource: mcpUrl,
  });
  app.all(
    "/mcp",
    cors({ origin: true, exposedHeaders: ["WWW-Authenticate", "Mcp-Session-Id", "Mcp-Protocol-Version"] }),
    rateLimit(600),
    requestLog(db),
    bearer,
    rateLimit(300, (req) => String((req as { auth?: { extra?: { accountId?: string } } }).auth?.extra?.accountId)),
    express.json({ limit: "1mb" }),
    (req, res) => void node(req, res, req.body),
  );

  // Live: the process answers. Ready: it can do work (database reachable, not shutting down).
  app.get("/healthz", (_req, res) => res.json({ ok: true, billing: billing.mode }));
  app.get("/readyz", (_req, res) => {
    try {
      db.prepare("SELECT 1 FROM accounts LIMIT 1").get();
      res.status(state.stopping ? 503 : 200).json({ ready: !state.stopping });
    } catch {
      res.status(503).json({ ready: false });
    }
  });
  app.get("/docs", (_req, res) => res.redirect("https://github.com/sibrahimpa1/mcp-commerce-kit#readme"));

  // --- Dev-only reference MCP Apps host (demo mode only): exercises the invoice view locally.
  const hostDir = join(dirname(fileURLToPath(import.meta.url)), existsSync(join(dirname(fileURLToPath(import.meta.url)), "../dist-host")) ? "../dist-host" : "../../dist-host");
  if (cfg.demoBilling && existsSync(hostDir)) app.use("/dev/app-host", express.static(hostDir));

  // --- GTM dashboard (static build), when present.
  const dash = cfg.dashboardDir;
  if (dash && existsSync(dash)) {
    // Hashed assets cache for a day; index.html must revalidate so a new build shows up at once.
    app.use(express.static(dash, { index: "index.html", maxAge: "1d", setHeaders: (res, p) => { if (p.endsWith(".html")) res.setHeader("Cache-Control", "no-cache"); } }));
    app.get(/^\/(?!(?:mcp|oauth|billing|partner|api|dev|\.well-known|healthz|readyz)(?:\/|$)).*/, (_req, res) => res.set("Cache-Control", "no-cache").sendFile(join(dash, "index.html")));
  }
  app.use((_req, res) => { res.status(404).json({ error: "not found" }); });
  app.use(errorHandler);
  return { app, billing, state };
}
