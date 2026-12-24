/**
 * Capture the README screenshots from a running server (default http://localhost:8787),
 * using a locally installed Chrome (or CHROME_PATH) through playwright-core.
 *
 *   npm run dev            # in another terminal (demo mode, seeded data)
 *   npm run demo           # optional: adds live events
 *   npm run screenshots
 */
import { chromium, type Page } from "playwright-core";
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

// Console
const api = async <T,>(path: string) => (await (await fetch(`${BASE}/api/console${path}`)).json()) as T;
const urgent = (await api<{ rows: { id: string; reason: string }[] }>("/accounts")).rows;
const gated = (await api<{ rows: { id: number }[] }>("/requests?outcome=gated")).rows[0].id;

await page.goto(`${BASE}/#accounts/${urgent.find((r) => r.reason === "past_due")!.id}`);
await page.getByRole("slider", { name: "Date" }).focus();
await page.keyboard.press("PageUp");
await page.keyboard.press("PageUp");
await shot(page, "accounts");
await page.goto(`${BASE}/#accounts/${urgent.find((r) => r.reason === "limit_reached")!.id}`);
await page.locator(".spend").evaluate((el) => el.scrollIntoView({ block: "center" }));
await shot(page, "spend-limit");
for (const [hash, name] of [[`requests/${gated}`, "requests"], ["metering", "metering"], ["pricing", "pricing"]] as const) {
  await page.goto(`${BASE}/#${hash}`);
  await page.waitForSelector("main table, main .path");
  await shot(page, name);
}

// MCP App inside the assistant page: OAuth consent → invoice → paywall banner
// An emulated 2x scale doesn't reach a sandboxed frame, so this window really is 2x.
const sharp = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--force-device-scale-factor=2", "--window-size=1440,1140"] });
const app = await (await sharp.newContext({ viewport: null, colorScheme: "light", locale: "en-AU" })).newPage();
await app.goto(`${BASE}/dev/app-host/`);
await app.waitForURL(/\/oauth\/authorize/);
await app.fill("#email", `owner+${Date.now().toString(36)}@saltbush.example`);
await app.fill("#business", "Saltbush Coffee Roasters");
await app.click("button[type=submit]");
await app.waitForURL(/\/dev\/app-host\/$/);
const frame = app.frameLocator("iframe.app");
await frame.getByRole("heading", { name: "Tax invoice" }).waitFor();
await app.waitForTimeout(500); // the frame is still growing to fit the invoice
await frame.getByRole("button", { name: /Finalise invoice/ }).click();
await frame.getByText("Finalising is a Pro feature").waitFor();
await shot(app, "mcp-app-paywall"); // also lets the frame settle
await frame.getByRole("button", { name: "Start free trial" }).click();
await frame.getByText(/Finalised as INV-/).waitFor();

await sharp.close();
await browser.close();
