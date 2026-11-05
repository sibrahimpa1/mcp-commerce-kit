/**
 * Scripted walk through the funnel against a running server, using the
 * official MCP client SDK. It signs in through the real consent form (the
 * POST a browser would make), then plays a short conversation:
 * free tools → paywall → trial → finalised invoice.
 *
 *   npm run demo                      # against http://localhost:8787
 *   MCP_URL=https://host/mcp npm run demo
 *   npm run demo -- --token-only      # just print an access token (for MCP Inspector)
 */
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/client";

const MCP_URL = new URL(process.env.MCP_URL ?? "http://localhost:8787/mcp");
const EMAIL = process.env.DEMO_EMAIL ?? `demo+${Date.now().toString(36)}@saltbush.example`;
const tokenOnly = process.argv.includes("--token-only");

class ConsentFormProvider implements OAuthClientProvider {
  info?: any; tok?: any; verifier = ""; discovery?: any; authUrl?: URL;
  get redirectUrl() { return "http://127.0.0.1:53682/callback"; }
  get clientMetadata() {
    return { client_name: "Wattle demo client", redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() { return this.info; }
  saveClientInformation(i: any) { this.info = i; }
  tokens() { return this.tok; }
  saveTokens(t: any) { this.tok = t; }
  redirectToAuthorization(url: URL) { this.authUrl = url; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
  saveDiscoveryState(d: any) { this.discovery = d; }
  discoveryState() { return this.discovery; }
}

/** Do what the user does on the consent page: enter an email and press Allow. */
async function consent(authUrl: URL): Promise<URLSearchParams> {
  // Like a browser: load the consent page and submit exactly the fields its form carries.
  const html = await fetch(authUrl).then((r) => r.text());
  const form = new URLSearchParams(
    [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2].replace(/&amp;/g, "&")]),
  );
  form.set("email", EMAIL);
  form.set("business_name", "Saltbush Coffee Roasters");
  const res = await fetch(new URL("/oauth/authorize", authUrl), { method: "POST", body: form, redirect: "manual", headers: { origin: authUrl.origin } });
  return new URL(res.headers.get("location")!).searchParams;
}

async function connect() {
  const provider = new ConsentFormProvider();
  let transport = new StreamableHTTPClientTransport(MCP_URL, { authProvider: provider });
  let client = new Client({ name: "wattle-demo", version: "0.1.0" });
  try {
    await client.connect(transport);
  } catch (e) {
    if (!(e instanceof UnauthorizedError)) throw e;
    const cb = await consent(provider.authUrl!);
    await transport.finishAuth(cb.get("code")!, cb.get("iss") ?? undefined);
    transport = new StreamableHTTPClientTransport(MCP_URL, { authProvider: provider });
    client = new Client({ name: "wattle-demo", version: "0.1.0" });
    await client.connect(transport);
  }
  return { client, provider };
}

const say = (who: string, text: string) => console.log(`\n\x1b[1m${who}\x1b[0m ${text}`);
const text = (r: any) => (r.content?.[0]?.text as string) ?? "";

const { client, provider } = await connect();
if (tokenOnly) {
  console.log(provider.tok.access_token);
  process.exit(0);
}
console.log(`Connected to ${MCP_URL} as ${EMAIL}`);
const { tools } = await client.listTools();
console.log(`Tools: ${tools.map((t) => t.name).join(", ")}`);

const abn = JSON.parse(((await client.readResource({ uri: "wattle://register/sample-abns" })).contents[0] as any).text)[0];

say("User:", "What's the GST in a $1,650 invoice?");
say("Tool:", text(await client.callTool({ name: "calculate_gst", arguments: { amount: 1650, mode: "extract" } })));

say("User:", `Is ABN ${abn.abn} legit?`);
say("Tool:", text(await client.callTool({ name: "check_abn", arguments: { abn: abn.abn } })));

say("User:", "Invoice Harbour Cafe for 12 kg of espresso beans at $42/kg.");
const inv = await client.callTool({
  name: "create_invoice",
  arguments: { seller: { name: abn.entityName, abn: abn.abn }, buyer: { name: "Harbour Cafe" }, lines: [{ description: "Espresso beans 1kg", quantity: 12, unitPrice: 42 }] },
});
say("Tool:", text(inv));

say("User:", "Great, finalise it so I can send it.");
const gated = await client.callTool({ name: "finalize_invoice", arguments: { invoiceId: (inv.structuredContent as any).invoiceId } });
say("Tool:", text(gated).split("\n")[0]);

say("User:", "OK, start the free trial.");
say("Tool:", text(await client.callTool({ name: "start_trial", arguments: {} })));
say("Tool:", text(await client.callTool({ name: "finalize_invoice", arguments: { invoiceId: (inv.structuredContent as any).invoiceId } })));
say("Tool:", text(await client.callTool({ name: "account_status", arguments: {} })));
console.log(`\nAccess token (1h) for MCP Inspector:\n${provider.tok.access_token}`);
await client.close();
