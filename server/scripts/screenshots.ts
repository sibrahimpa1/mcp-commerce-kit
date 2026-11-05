/**
 * Capture the README screenshots from a running server (default http://localhost:8787),
 * using the locally installed Chrome through playwright-core.
 *
 *   npm run dev            # in another terminal (demo mode, seeded data)
 *   npm run demo           # optional: adds live events
 *   npm run screenshots
 */
import { chromium, type Page } from "playwright-core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const OUT = resolve(import.meta.dirname, "../../docs/screenshots");
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 2, colorScheme: "light", locale: "en-AU" });
const page = await ctx.newPage();
const shot = async (p: Page, name: string, fullPage = false) => {
  await p.waitForTimeout(600);
  await p.screenshot({ path: `${OUT}/${name}.png`, fullPage });
  console.log(`✓ ${name}.png`);
};

// Dashboard pages
for (const [hash, name] of [["overview", "dashboard-overview"], ["channels", "dashboard-channels"], ["usage", "dashboard-usage"], ["connect", "dashboard-connect"]] as const) {
  await page.goto(`${BASE}/#${hash}`);
  await page.waitForSelector("main h1");
  await page.waitForSelector(".card");
  await shot(page, name, true);
}

// Simulator with a scenario: raise Pro to A$39 and double the free quota.
await page.goto(`${BASE}/#simulator`);
await page.waitForSelector('input[aria-label="Pro price"]');
const setRange = async (label: string, value: number) =>
  page.$eval(`input[aria-label="${label}"]`, (el, v) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, String(v));
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
await setRange("Pro price", 39);
await setRange("Free tool calls / month", 100);
await page.waitForTimeout(800);
await shot(page, "dashboard-simulator", true);

// Dark mode overview
const dark = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 2, colorScheme: "dark", locale: "en-AU" });
const dp = await dark.newPage();
await dp.goto(`${BASE}/#overview`);
await dp.waitForSelector(".card");
await shot(dp, "dashboard-overview-dark");

// MCP App inside the reference host: OAuth consent → invoice → paywall banner
const app = await ctx.newPage();
await app.setViewportSize({ width: 1100, height: 1000 });
await app.goto(`${BASE}/dev/app-host/`);
await app.waitForURL(/\/oauth\/authorize/);
await app.fill("#email", `owner+${Date.now().toString(36)}@saltbush.example`);
await app.fill("#business", "Saltbush Coffee Roasters");
await shot(app, "oauth-consent");
await app.click("button[type=submit]");
await app.waitForURL(/\/dev\/app-host\/$/);
const frame = app.frameLocator("iframe.app");
await frame.getByText("Tax invoice").waitFor();
await shot(app, "mcp-app-invoice");
await frame.getByRole("button", { name: /Finalise invoice/ }).click();
await frame.getByText("Finalising is a Pro feature").waitFor();
await shot(app, "mcp-app-paywall");
await frame.getByRole("button", { name: "Start free trial" }).click();
await frame.getByText(/Finalised as INV-/).waitFor();
await shot(app, "mcp-app-finalised");

// Checkout page, reached the way a user reaches it: the upgrade link from a tool result.
const token = await app.evaluate(() => JSON.parse(sessionStorage.getItem("wattle-host:tokens") ?? "{}").access_token as string);
const client = new Client({ name: "screenshots", version: "0.1.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
const up = await client.callTool({ name: "upgrade_plan", arguments: { plan: "business" } });
await client.close();
await app.goto((up.structuredContent as { url: string }).url);
await app.waitForURL(/demo-checkout/);
await shot(app, "checkout");

await browser.close();
