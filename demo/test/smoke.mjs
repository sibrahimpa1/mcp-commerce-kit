/**
 * Clicks through the built demo in a real browser at three widths, served
 * under /mcp-commerce-kit/ by a plain file server. Fails on any console error,
 * failed request, request to another host, or sideways scroll.
 *
 *   npm run build && npm run smoke [-- 1400 390]     CHROME_PATH=… to pick a browser
 */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, join, normalize } from "node:path";

const { chromium } = createRequire(new URL("../../server/package.json", import.meta.url))("playwright-core");
const DIST = new URL("../dist/", import.meta.url).pathname.replace(/%20/g, " ");
const BASE = "/mcp-commerce-kit/";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".woff2": "font/woff2" };
const files = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (!path.startsWith(BASE)) return res.writeHead(404).end();
  let file = join(DIST, normalize(path.slice(BASE.length)));
  try {
    if ((await stat(file)).isDirectory()) file = join(file, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(await readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise((r) => files.listen(Number(process.env.PORT ?? 0), "127.0.0.1", r));
const ORIGIN = `http://localhost:${files.address().port}`, B = ORIGIN + BASE;
const SHOTS = process.env.SHOTS;

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
let failures = 0;
const bad = (width, what) => { failures++; console.log(`FAIL ${width} ${what}`); };

for (const width of process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1400, 1024, 390]) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, locale: "en-AU", acceptDownloads: true });
  ctx.setDefaultTimeout(15_000);
  const watch = (page) => {
    page.on("console", (m) => { if (["error", "warning"].includes(m.type())) bad(width, `console: ${m.text()}`); });
    page.on("pageerror", (e) => bad(width, `page error: ${e.message}`));
    page.on("requestfailed", (r) => { if (!r.url().startsWith("blob:")) bad(width, `request failed: ${r.url()}`); });
  };
  ctx.on("page", watch);
  ctx.on("request", (r) => { if (!r.url().startsWith(ORIGIN) && !/^(blob|data|about):/.test(r.url())) bad(width, `outside request: ${r.url()}`); });
  ctx.on("response", (r) => { if (r.status() >= 400) bad(width, `${r.status()} ${r.url()}`); });
  const p = await ctx.newPage();
  const get = (path) => p.evaluate((x) => fetch(x).then((r) => r.json()), path);
  const toast = (t) => p.locator(".toast", { hasText: t }).waitFor();
  const step = async (name, run, page = p) => {
    try {
      await run();
      const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (over > 0) bad(width, `${name}: ${over}px sideways scroll`);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${width}-${name.replace(/\W+/g, "-")}.png` });
      console.log(`ok   ${width} ${name}`);
    } catch (e) {
      bad(width, `${name}: ${e.message.split("\n").slice(0, 4).join(" | ")}`);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${width}-FAIL-${name.replace(/\W+/g, "-")}.png` });
      await page.keyboard.press("Escape");
    }
  };
  const until = (fn, arg) => p.waitForFunction(fn, arg);
  const slider = () => p.getByRole("slider", { name: "Date" });

  await step("opens on an overdue account", async () => { await p.goto(B); await p.getByText(/^Payment overdue/).first().waitFor(); await slider().waitFor(); });
  const ids = await p.evaluate(async () => {
    const rows = (f) => fetch(`/api/console/accounts?filter=${f}`).then((r) => r.json()).then((r) => r.rows);
    return { near: (await rows("attention")).find((r) => r.reason === "near_cap")?.id ?? (await rows("free"))[0].id, pro: (await rows("active")).filter((r) => r.plan === "pro")[3].id, over: (await rows("past_due"))[0].id };
  });

  await step("date by keyboard, clock, reset", async () => {
    await slider().focus();
    for (let i = 0; i < 2; i++) await p.keyboard.press("PageUp");
    await p.getByRole("heading", { name: /^Access on/ }).waitFor();
    await p.getByRole("button", { name: /^Run to/ }).click(); await toast("Clock moved");
    await p.reload(); await p.getByText(/^Test clock:/).waitFor();
    await p.getByRole("button", { name: "Reset", exact: true }).click(); await toast("Back to today"); await p.getByText(/^Payment overdue/).first().waitFor();
  });
  await step("date by drag", async () => {
    const track = p.locator(".track svg"); await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    await p.mouse.move(box.x + box.width * 0.8, box.y + 45); await p.mouse.down(); await p.mouse.move(box.x + box.width * 0.9, box.y + 45, { steps: 4 }); await p.mouse.up();
    await p.getByRole("heading", { name: /^Access on/ }).waitFor(); await p.getByRole("button", { name: "Back to now" }).click();
  });
  await step("collect a payment, undo", async () => { await p.getByRole("button", { name: "Collect payment" }).click(); await toast("Overdue invoice paid"); await p.locator(".toast").getByRole("button", { name: "Undo" }).click(); await toast("Undone"); await p.getByText(/^Payment overdue/).first().waitFor(); });
  await step("change plan", async () => {
    await p.goto(`${B}#accounts/${ids.pro}`); await p.getByRole("button", { name: "Change plan" }).click(); await p.getByText("Due now").waitFor();
    await p.getByRole("button", { name: /^Charge/ }).click(); await toast("Now on Business");
    await p.reload(); await p.getByText(/^Business, renews/).waitFor();
    await p.getByRole("button", { name: "Change plan" }).click(); await p.getByRole("button", { name: "Schedule change" }).click(); await toast("Moves to Pro");
  });
  await step("exception with end and reason", async () => {
    await p.goto(`${B}#accounts/${ids.near}`); await p.getByRole("button", { name: "Add exception" }).click(); await p.getByLabel("Reason").fill("Support case 9");
    await p.locator("dialog").getByRole("button", { name: "Add exception" }).click(); await toast("Exception added"); await p.getByRole("listitem").getByText("100 of 100 extra calls left").waitFor(); await p.getByText(/Support case 9, until/).waitFor();
  });
  await step("declined card, then the future", async () => {
    await p.goto(`${B}#accounts/${ids.pro}`); await p.locator(".menu summary", { hasText: "More" }).click(); await p.getByRole("button", { name: "Decline the next charge" }).click(); await toast("The next charge will be declined");
    await p.locator(".steps", { hasText: "Card declined" }).waitFor();
  });
  await step("spend limit reached, raised, undone", async () => {
    const capped = (await get("/api/console/accounts?filter=attention")).rows.find((r) => r.reason === "limit_reached").id;
    await p.goto(`${B}#requests/account:${capped}`); await p.getByRole("button", { name: "Test call" }).click(); await p.getByRole("button", { name: "Send call" }).click(); await p.locator("dialog").waitFor({ state: "detached" }); await p.getByText(/for extra calls is reached/).waitFor();
    await p.goto(`${B}#accounts/${capped}`); await p.locator(".spend").getByText("Calls stopped").waitFor();
    if (SHOTS) { await p.locator(".spend").scrollIntoViewIfNeeded(); await p.screenshot({ path: `${SHOTS}/${width}-spend-card.png` }); }
    await p.getByRole("button", { name: "Change limit" }).click(); await p.getByLabel(/^Most that extra calls/).fill("nope"); await p.getByText("From 0 to 10,000").waitFor();
    await p.getByRole("button", { name: "A$50", exact: true }).click(); if (SHOTS) await p.screenshot({ path: `${SHOTS}/${width}-limit-dialog.png` });
    await p.getByRole("button", { name: "Save limit" }).click(); await toast("Extra calls stop at A$50.00"); await p.locator(".spend").getByText("Calls stopped").waitFor({ state: "detached" });
    await p.locator(".toast").getByRole("button", { name: "Undo" }).click(); await toast("Undone"); await p.locator(".spend").getByText("Calls stopped").waitFor();
  });
  await step("test call and its decision", async () => {
    await p.goto(`${B}#requests/account:${ids.near}`); await p.getByRole("button", { name: "Test call" }).click(); await p.locator("dialog select").nth(1).selectOption("check_abns_bulk");
    await p.getByRole("button", { name: "Send call" }).click(); await p.getByText("Same call on another plan").waitFor(); await p.getByText("Bulk ABN check needs Business").waitFor();
  });
  await step("webhook replay and bad signature", async () => {
    const h = (await get("/api/console/deliveries?outcome=failed")).rows[0].id;
    await p.goto(`${B}#webhooks/${h}`); await p.getByRole("button", { name: "Replay" }).click(); await toast("Replayed: applied");
    if (width < 861) await p.getByRole("link", { name: "All webhooks" }).click();
    await p.getByRole("button", { name: "Test event" }).click(); await p.getByLabel("Delivery").selectOption("signature"); await p.locator("dialog option").first().waitFor({ state: "attached" });
    await p.getByRole("button", { name: "Send event" }).click(); await p.getByText("Bad signature, signature does not match").waitFor();
  });
  await step("metering", async () => { await p.goto(`${B}#metering`); await p.getByRole("button", { name: /^Fix/ }).waitFor(); await p.getByRole("button", { name: "Fix all" }).click(); await p.getByText("Both sides agree.").waitFor(); });
  await step("pricing and export", async () => {
    await p.goto(`${B}#pricing`); await p.getByLabel("Pro Price, A$ a month").fill("20"); await until(() => /−A\$/.test(document.querySelector(".answer")?.textContent ?? ""));
    const [d] = await Promise.all([p.waitForEvent("download"), p.getByRole("button", { name: "Export CSV" }).click()]);
    if (!/^price-change-.*\.csv$/.test(d.suggestedFilename())) throw new Error("wrong file name");
  });
  await step("projection", async () => { await p.goto(`${B}#pricing/projection`); await p.getByLabel("Pro price").fill("49"); await p.locator("b.edited").waitFor(); });
  await step("growth", async () => { await p.goto(`${B}#growth`); await p.getByRole("button", { name: "Channel" }).click(); await p.getByText("SCX Books Assistant").waitFor(); });
  await step("partner key and client", async () => {
    await p.goto(`${B}#settings`); await p.getByRole("button", { name: "Create key" }).click(); await p.getByRole("button", { name: "Add this client" }).click();
    await p.getByRole("heading", { name: "Client Pty Ltd" }).waitFor(); await p.getByText("via Demo Agency").waitFor();
  });

  const view = p.frameLocator("iframe.app");
  // The browser sends a click to the page instead of the frame for a few milliseconds after the frame grows.
  const settled = async () => { await view.getByRole("button", { name: /inalise|Upgrade/ }).first().waitFor(); await p.waitForTimeout(400); };
  await step("invoice in the chat", async () => { if (width < 861) await p.goto(`${B}chat/`); else await p.getByRole("link", { name: "Assistant" }).click(); await view.getByRole("button", { name: "Finalise invoice" }).waitFor(); await view.getByText("Draft · made with Wattle Free").waitFor(); });
  await step("tab through the invoice", async () => {
    await view.getByLabel("Quantity, line 1").fill("19"); await p.keyboard.press("Tab"); await view.getByText("A$1,201.00").waitFor();
    await view.locator('[aria-label="Unit price, line 1"]:focus').waitFor();
  });
  await step("edit, offer, trial, finalise", async () => {
    // Straight from the field to the button, one click.
    await view.getByLabel("Quantity, line 1").fill("20"); await view.getByRole("button", { name: "Save and finalise" }).click(); await view.getByText("A$1,247.20").waitFor(); await view.getByText("Finalising is a Pro feature").waitFor();
    await settled(); await view.getByRole("button", { name: "Start free trial" }).click(); await view.getByText("Finalised as INV-0001").waitFor();
    await p.reload(); await view.getByText("Finalised as INV-0001").waitFor();
  });
  await step("plan card, a refused question and a served one", async () => {
    await p.getByText("Pro trial", { exact: true }).waitFor();
    await p.getByRole("button", { name: "Check my suppliers" }).click(); await p.getByRole("button", { name: "Get Business" }).waitFor();
    await p.getByRole("button", { name: "Estimate my BAS" }).click(); await p.getByText("A$2,350.00").waitFor();
  });
  await step("a spend limit the assistant can set but not raise", async () => {
    await p.getByRole("button", { name: "Cap extra calls at A$5" }).click(); await p.getByText("Extra calls stop at A$5.00").waitFor(); await p.getByText("A$0.00 of A$5.00").waitFor();
    await p.getByRole("button", { name: "Raise the cap to A$20" }).click();
    const [tab] = await Promise.all([ctx.waitForEvent("page"), p.getByRole("button", { name: "Raise it to A$20.00" }).click()]);
    await tab.getByLabel("New limit, A$").fill("lots"); await tab.getByRole("button", { name: "Save limit" }).click().catch(() => {}); await tab.getByText("Enter an amount").waitFor();
    if (SHOTS) await tab.screenshot({ path: `${SHOTS}/${width}-limit-page.png` });
    await tab.getByLabel("New limit, A$").fill("20"); await tab.getByRole("button", { name: "Save limit" }).click(); await tab.getByRole("heading", { name: "Extra calls stop at A$20.00" }).waitFor(); await tab.close();
  });
  await step("the console shows the chat's customer", async () => {
    const id = (await get("/api/console/accounts?filter=all&q=owner@saltbush.example")).rows[0].id;
    await p.goto(`${B}#accounts/${id}`); await p.getByText(/^Pro trial, ends/).waitFor();
  });
  await step("sign in as someone else, upgrade at checkout", async () => {
    await p.goto(`${B}chat/`); await p.getByRole("button", { name: "Sign out" }).click(); await p.getByLabel("Work email").fill("second@client.example"); await p.getByRole("button", { name: "Allow" }).click();
    await view.getByRole("button", { name: "Finalise invoice" }).click();
    await view.getByText("Finalising is a Pro feature").waitFor(); await settled();
    const [shop] = await Promise.all([ctx.waitForEvent("page"), view.getByRole("button", { name: "Upgrade to Pro" }).click()]);
    await shop.getByText("Demo checkout. No card, no real payment.").waitFor(); await shop.reload();
    await shop.getByRole("button", { name: /^Pay/ }).click(); await shop.getByRole("heading", { name: "You're upgraded" }).waitFor(); await shop.close();
    await Promise.all([p.waitForEvent("load"), p.getByRole("button", { name: "New invoice" }).click()]); await settled(); await view.getByRole("button", { name: "Finalise invoice" }).click(); await view.getByText("Finalised as INV-0001").waitFor();
  });
  await step("reset", async () => {
    await p.goto(`${B}#settings`); await p.locator("main").getByRole("button", { name: "Reset demo" }).click(); await p.getByText(/^Payment overdue/).first().waitFor();
    if ((await get("/api/console/accounts?filter=all&q=saltbush.example")).rows.length) throw new Error("the chat's customer is still there");
    await p.goto(`${B}chat/`); await view.getByRole("button", { name: "Finalise invoice" }).waitFor();
  });
  await ctx.close();
}
await browser.close();
files.close();
console.log(failures ? `${failures} problems` : "all good");
process.exit(failures ? 1 : 0);
