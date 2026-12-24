import { randomBytes } from "node:crypto";

/**
 * Runtime configuration. Everything has a safe default so `npm run dev` works
 * with no environment at all: no Stripe key means demo billing, no public URL
 * means localhost.
 */
export interface Config {
  port: number;
  /** Public origin of this service, e.g. https://mcp.wattle.example (no trailing slash). */
  publicUrl: string;
  /** Canonical MCP resource URI (RFC 8707 / RFC 9728): `${publicUrl}/mcp`. */
  mcpUrl: string;
  databasePath: string;
  /** Stripe secret key. Only `sk_test_` / `rk_test_` keys are accepted. */
  stripeSecretKey: string | undefined;
  stripeWebhookSecret: string;
  /** Demo mode: simulated checkout + locally signed webhooks, no network calls. */
  demoBilling: boolean;
  /** Let the authorize page auto-approve (used by tests and the scripted demo client). */
  oauthAutoApprove: boolean;
  /** Allow http:// Client ID Metadata Document URLs on localhost (local testing only). */
  allowInsecureCimd: boolean;
  /** Seed the GTM dataset on first boot. */
  seedOnBoot: boolean;
  /** Static dashboard build to serve at `/` (optional). */
  dashboardDir: string | undefined;
  allowedHosts: string[] | undefined;
  /** HMAC key for one-click upgrade links handed out inside tool results. */
  linkSecret: string;
  /** Admin key for the GTM dashboard API (open in demo mode when unset). */
  adminKey: string | undefined;
  /** Interface to listen on. Loopback unless set, so a laptop never serves its LAN by accident. */
  host: string;
  /** Number of reverse proxies in front (Express "trust proxy"). 0 ignores X-Forwarded-For. */
  trustProxy: number;
}

const isLoopback = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname) || hostname.endsWith(".localhost");
const strong = (v: string | undefined, min: number) => !!v && v.length >= min && !/change-me|demo_local_only/.test(v);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 8787);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
  const key = env.STRIPE_SECRET_KEY?.trim() || undefined;
  if (key && !/^(sk|rk)_test_/.test(key)) {
    // Hard stop: this project is a reference implementation and must never touch live money.
    throw new Error("STRIPE_SECRET_KEY must be a Stripe *test mode* key (sk_test_… or rk_test_…).");
  }
  const demoBilling = !key || env.BILLING_MODE === "demo";
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() || undefined;
  const linkSecret = env.LINK_SIGNING_SECRET?.trim() || undefined;
  const adminKey = env.ADMIN_API_KEY?.trim() || undefined;
  if (!demoBilling && !webhookSecret) {
    // A guessable signing secret would let anyone post a "paid" event.
    throw new Error("STRIPE_WEBHOOK_SECRET is required with a Stripe key.");
  }
  if (!isLoopback(new URL(publicUrl).hostname)) {
    // Localhost defaults (open console, email-only sign-in) are not safe on a reachable host.
    const missing = [
      !strong(linkSecret, 32) && "LINK_SIGNING_SECRET (32+ characters)",
      !strong(adminKey, 24) && "ADMIN_API_KEY (24+ characters)",
      env.ALLOW_DEMO_SIGN_IN !== "1" && "ALLOW_DEMO_SIGN_IN=1 (the built-in sign-in accepts any email; put an identity provider in front instead)",
    ].filter(Boolean);
    if (missing.length) throw new Error(`PUBLIC_URL is not localhost. Set ${missing.join(", ")}.`);
    if (env.OAUTH_AUTO_APPROVE === "1") throw new Error("OAUTH_AUTO_APPROVE only works on localhost.");
  }
  return {
    port,
    publicUrl,
    mcpUrl: `${publicUrl}/mcp`,
    databasePath: env.DATABASE_PATH ?? "./data/wattle.db",
    stripeSecretKey: key,
    stripeWebhookSecret: webhookSecret ?? `whsec_${randomBytes(24).toString("hex")}`,
    demoBilling,
    oauthAutoApprove: env.OAUTH_AUTO_APPROVE === "1",
    allowInsecureCimd: env.ALLOW_INSECURE_CIMD === "1" || isLoopback(new URL(publicUrl).hostname),
    seedOnBoot: env.SEED_ON_BOOT !== "0",
    dashboardDir: env.DASHBOARD_DIR,
    allowedHosts: env.ALLOWED_HOSTS ? env.ALLOWED_HOSTS.split(",").map((h) => h.trim()) : undefined,
    linkSecret: linkSecret ?? randomBytes(32).toString("hex"),
    adminKey,
    host: env.HOST?.trim() || "127.0.0.1",
    trustProxy: Number(env.TRUST_PROXY ?? 0) || 0,
  };
}
