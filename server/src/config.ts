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
}

const DEMO_WEBHOOK_SECRET = "whsec_demo_local_only_not_a_secret";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 8787);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
  const key = env.STRIPE_SECRET_KEY?.trim() || undefined;
  if (key && !/^(sk|rk)_test_/.test(key)) {
    // Hard stop: this project is a reference implementation and must never touch live money.
    throw new Error("STRIPE_SECRET_KEY must be a Stripe *test mode* key (sk_test_… or rk_test_…).");
  }
  const demoBilling = !key || env.BILLING_MODE === "demo";
  return {
    port,
    publicUrl,
    mcpUrl: `${publicUrl}/mcp`,
    databasePath: env.DATABASE_PATH ?? "./data/wattle.db",
    stripeSecretKey: key,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET?.trim() || DEMO_WEBHOOK_SECRET,
    demoBilling,
    oauthAutoApprove: env.OAUTH_AUTO_APPROVE === "1",
    allowInsecureCimd: env.ALLOW_INSECURE_CIMD === "1" || publicUrl.startsWith("http://localhost"),
    seedOnBoot: env.SEED_ON_BOOT !== "0",
    dashboardDir: env.DASHBOARD_DIR,
    allowedHosts: env.ALLOWED_HOSTS ? env.ALLOWED_HOSTS.split(",").map((h) => h.trim()) : undefined,
    linkSecret: env.LINK_SIGNING_SECRET ?? "dev-link-secret-change-me",
    adminKey: env.ADMIN_API_KEY || undefined,
  };
}
