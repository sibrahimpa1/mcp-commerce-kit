/**
 * End to end with the official MCP TypeScript client: it discovers the
 * authorization server from the 401, registers itself, runs PKCE, gets a
 * token and calls tools — the same dance a Claude connector performs. Then it
 * walks the commercial funnel: free use → paywall → trial → quota → checkout → paid.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { startTestServer, type TestServer } from "./helpers.js";
import { SYNTHETIC_REGISTER } from "../src/domain/abn.js";
import { hasFunnelEvent } from "../src/accounts.js";
import { INVOICE_VIEW_URI } from "../src/mcp/server.js";

let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s.close(); });

class TestOAuthProvider implements OAuthClientProvider {
  info?: any; tok?: any; verifier = ""; lastAuthUrl?: URL; discovery?: any;
  saveDiscoveryState(d: any) { this.discovery = d; }
  discoveryState() { return this.discovery; }
  constructor(private email: string) {}
  get redirectUrl() { return "http://127.0.0.1:53682/callback"; }
  get clientMetadata() {
    return { client_name: "E2E test client", redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() { return this.info; }
  saveClientInformation(i: any) { this.info = i; }
  tokens() { return this.tok; }
  saveTokens(t: any) { this.tok = t; }
  redirectToAuthorization(url: URL) { url.searchParams.set("login_hint", this.email); this.lastAuthUrl = url; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
}

async function connect(email: string) {
  const provider = new TestOAuthProvider(email);
  const mcpUrl = new URL(s.cfg.mcpUrl);
  let transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
  let client = new Client({ name: "e2e", version: "1.0.0" });
  try {
    await client.connect(transport);
  } catch (e) {
    expect(e).toBeInstanceOf(UnauthorizedError);
    // "Browser" step: the auto-approving authorize endpoint redirects with the code.
    const res = await fetch(provider.lastAuthUrl!, { redirect: "manual" });
    const cb = new URL(res.headers.get("location")!);
    await transport.finishAuth(cb.searchParams.get("code")!, cb.searchParams.get("iss") ?? undefined);
    transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    client = new Client({ name: "e2e", version: "1.0.0" });
    await client.connect(transport);
  }
  return { client, provider };
}

const sc = (r: any) => r.structuredContent as any;
const seller = { name: SYNTHETIC_REGISTER[0].entityName, abn: SYNTHETIC_REGISTER[0].abn };

describe("MCP over Streamable HTTP with OAuth", () => {
  it("walks the whole funnel", async () => {
    const { client } = await connect("e2e@saltbush.example");
    const acctId = (s.db.prepare("SELECT id FROM accounts WHERE email = ?").get("e2e@saltbush.example") as { id: string }).id;
    expect(hasFunnelEvent(s.db, acctId, "installed")).toBe(true);

    // Discovery: tools, the MCP App binding, and the UI resource.
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["calculate_gst", "check_abn", "create_invoice", "finalize_invoice", "estimate_bas", "account_status", "start_trial", "upgrade_plan"]));
    const createInvoice = tools.find((t) => t.name === "create_invoice")!;
    expect((createInvoice._meta as any)?.ui?.resourceUri).toBe(INVOICE_VIEW_URI);
    const view = await client.readResource({ uri: INVOICE_VIEW_URI });
    expect(view.contents[0].mimeType).toBe("text/html;profile=mcp-app");
    expect((view.contents[0] as any).text).toContain("<html");

    // Free value first.
    const gst = await client.callTool({ name: "calculate_gst", arguments: { amount: 1100, mode: "extract" } });
    expect(sc(gst)).toMatchObject({ gstCents: 10000, exclusiveCents: 100000 });
    await client.callTool({ name: "check_abn", arguments: { abn: seller.abn } });
    const inv = await client.callTool({
      name: "create_invoice",
      arguments: { seller, buyer: { name: "Harbour Cafe" }, lines: [{ description: "Espresso beans 1kg", quantity: 12, unitPrice: 42 }] },
    });
    expect(sc(inv).invoice.watermark).toMatch(/Free/);
    expect(sc(inv).canFinalize).toBe(false);
    expect(hasFunnelEvent(s.db, acctId, "activated")).toBe(true);

    // Paywall: a friendly result, not an error.
    const gated = await client.callTool({ name: "finalize_invoice", arguments: { invoiceId: sc(inv).invoiceId } });
    expect(gated.isError).toBeFalsy();
    expect(sc(gated)).toMatchObject({ upgradeRequired: true, reason: "feature", requiredPlan: "pro", trialAvailable: true });
    expect(sc(gated).upgradeUrl).toContain("/billing/upgrade?t=");

    // Trial in the conversation, then the same call works.
    const trial = await client.callTool({ name: "start_trial", arguments: {} });
    expect(sc(trial).started).toBe(true);
    const fin = await client.callTool({ name: "finalize_invoice", arguments: { invoiceId: sc(inv).invoiceId } });
    expect(sc(fin).invoice.number).toBe("INV-0001");
    expect(sc(fin).invoice.watermark).toBeUndefined();
    const bas = await client.callTool({ name: "estimate_bas", arguments: { transactions: [{ kind: "sale", amount: 11000 }, { kind: "purchase", amount: 2200 }] } });
    expect(sc(bas)).toMatchObject({ netGstCents: 80000, position: "payable" });
  });

  it("caps the free quota, then upgrades through checkout without reconnecting", async () => {
    const { client } = await connect("quota@x.example");
    const acctId = (s.db.prepare("SELECT id FROM accounts WHERE email = ?").get("quota@x.example") as { id: string }).id;
    // Use up the free plan (and the trial, so the offer is a straight upgrade).
    s.db.prepare("INSERT INTO funnel_events (account_id, type, created_at) VALUES (?, 'trial_started', ?)").run(acctId, new Date(Date.now() - 30 * 86_400_000).toISOString());
    const ins = s.db.prepare("INSERT INTO usage_events (account_id, tool, outcome, billable, created_at) VALUES (?, 'calculate_gst', 'ok', 0, ?)");
    for (let i = 0; i < 50; i++) ins.run(acctId, new Date().toISOString());

    const capped = await client.callTool({ name: "calculate_gst", arguments: { amount: 10, mode: "add" } });
    expect(sc(capped)).toMatchObject({ upgradeRequired: true, reason: "quota", trialAvailable: false });
    const text = (capped.content as any)[0].text as string;
    expect(text).toMatch(/A\$29\.00\/month incl\. GST/);

    // The one-click link → checkout → signed webhook → entitlement.
    const up = await fetch(sc(capped).upgradeUrl, { redirect: "manual" });
    expect(up.status).toBe(303);
    const checkout = up.headers.get("location")!;
    await fetch(`${checkout}/pay`, { method: "POST", redirect: "manual" });

    const after = await client.callTool({ name: "calculate_gst", arguments: { amount: 10, mode: "add" } });
    expect(sc(after)).toMatchObject({ inclusiveCents: 1100 });
    const status = await client.callTool({ name: "account_status", arguments: {} });
    expect(sc(status)).toMatchObject({ plan: "pro", status: "active", callsIncluded: 1000 });
    expect(hasFunnelEvent(s.db, acctId, "converted")).toBe(true);
  });

  it("rejects a token minted for another resource", async () => {
    const { provider } = await connect("aud@x.example");
    s.db.prepare("UPDATE tokens SET resource = 'https://other.example/mcp' WHERE account_id = (SELECT id FROM accounts WHERE email = 'aud@x.example')").run();
    const res = await fetch(s.cfg.mcpUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${provider.tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
  });
});
