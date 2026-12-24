/**
 * Reference MCP Apps host.
 *
 * A minimal stand-in for a chat client so the invoice view can be exercised
 * and screenshotted locally: it runs the real browser OAuth flow (DCR + PKCE +
 * consent page), calls `create_invoice` as the model would, then renders the
 * tool's ui:// resource in a sandboxed iframe through the official AppBridge,
 * which forwards the view's tool calls back to the MCP server.
 */
import { Client, StreamableHTTPClientTransport, type CallToolResult, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { AppBridge, PostMessageTransport, getToolUiResourceUri } from "@modelcontextprotocol/ext-apps/app-bridge";

export interface HostOptions {
  mcpUrl: URL;
  /** Where the sign-in returns to: this page. */
  redirect: string;
  /** Replaces the redirect to the consent page. Resolves with the authorization code. */
  signIn?: (url: URL) => Promise<string | undefined>;
  openLink?: (url: string) => void;
  /** Show this earlier result instead of creating a new invoice. */
  resume?: CallToolResult;
  onResult?: (result: CallToolResult) => void;
}

export const store = {
  get: (k: string) => { try { const v = sessionStorage.getItem(`wattle-host:${k}`); return v ? JSON.parse(v) : undefined; } catch { return undefined; } },
  set: (k: string, v: unknown) => { try { if (v === undefined) sessionStorage.removeItem(`wattle-host:${k}`); else sessionStorage.setItem(`wattle-host:${k}`, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

class BrowserProvider implements OAuthClientProvider {
  code?: string;
  constructor(private o: HostOptions) {}
  get redirectUrl() { return this.o.redirect; }
  get clientMetadata() {
    return { client_name: "Reference MCP Apps host", redirect_uris: [this.o.redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() { return store.get("client"); }
  saveClientInformation(i: unknown) { store.set("client", i); }
  tokens() { return store.get("tokens"); }
  saveTokens(t: unknown) { store.set("tokens", t); }
  async redirectToAuthorization(url: URL) {
    if (this.o.signIn) this.code = await this.o.signIn(url);
    else location.assign(url);
  }
  saveCodeVerifier(v: string) { store.set("verifier", v); }
  codeVerifier() { return store.get("verifier"); }
  saveDiscoveryState(d: unknown) { store.set("discovery", d); }
  discoveryState() { return store.get("discovery"); }
}

const $ = (id: string) => document.getElementById(id)!;
const log = (who: "user" | "assistant" | "tool", html: string) => {
  const el = document.createElement("div");
  el.className = `msg ${who}`;
  el.innerHTML = html;
  $("chat").appendChild(el);
  el.scrollIntoView({ block: "end" });
  return el;
};

async function connect(o: HostOptions): Promise<Client> {
  const provider = new BrowserProvider(o);
  const finish = async (code: string, iss?: string) => {
    const t = new StreamableHTTPClientTransport(o.mcpUrl, { authProvider: provider });
    await t.finishAuth(code, iss);
  };
  const open = async () => {
    const client = new Client({ name: "reference-apps-host", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(o.mcpUrl, { authProvider: provider })); // asks for consent if needed
    return client;
  };
  const params = new URLSearchParams(location.search);
  if (params.get("code")) {
    await finish(params.get("code")!, params.get("iss") ?? undefined);
    history.replaceState(null, "", o.redirect);
  }
  try {
    return await open();
  } catch (e) {
    if (!provider.code) throw e;
    await finish(provider.code, new URL(o.mcpUrl).origin);
    return open();
  }
}

const SAMPLE_ARGS = {
  seller: { name: "Saltbush Coffee Roasters Pty Ltd", abn: "53 004 085 616", email: "accounts@saltbush.example" },
  buyer: { name: "Harbour Cafe", email: "orders@harbourcafe.example" },
  lines: [
    { description: "Espresso blend, 1 kg", quantity: 12, unitPrice: 42 },
    { description: "Single origin (Ethiopia), 1 kg", quantity: 4, unitPrice: 56 },
    { description: "Oat milk, 1 L (GST-free)", quantity: 24, unitPrice: 3.2, gstFree: true },
  ],
  dueInDays: 14,
};

export async function runHost(o: HostOptions) {
  const client = await connect(o);
  $("status").textContent = "Connected";
  log("user", "Invoice Harbour Cafe for this week's order: 12 kg espresso blend at $42, 4 kg Ethiopian at $56, and 24 L oat milk at $3.20.");
  const { tools } = await client.listTools();
  const tool = tools.find((t) => t.name === "create_invoice")!;
  log("assistant", "I'll draft that as a tax invoice.");
  log("tool", `<code>create_invoice</code> <span class="faint">→ ${getToolUiResourceUri(tool)}</span>`);
  const result = o.resume ?? ((await client.callTool({ name: tool.name, arguments: SAMPLE_ARGS })) as CallToolResult);
  o.onResult?.(result);

  const uri = getToolUiResourceUri(tool)!;
  const res = await client.readResource({ uri });
  const html = (res.contents[0] as { text: string }).text;

  const frame = document.createElement("iframe");
  frame.className = "app";
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.title = "Invoice builder (MCP App)";
  const wrap = log("assistant", "");
  wrap.classList.add("app-wrap");
  wrap.appendChild(frame);

  const bridge = new AppBridge(null, { name: "reference-apps-host", version: "0.1.0" }, { openLinks: {}, serverTools: {}, logging: {}, updateModelContext: { text: {} } } as any, {
    hostContext: { theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light", displayMode: "inline", locale: "en-AU" },
  } as any);
  bridge.onopenlink = async ({ url }) => { if (o.openLink) o.openLink(url); else window.open(url, "_blank", "noopener"); return {}; };
  bridge.onsizechange = ({ height }) => { if (height) frame.style.height = `${Math.min(height + 4, 1200)}px`; };
  bridge.onupdatemodelcontext = async (p: any) => {
    const text = p?.content?.[0]?.text;
    if (text) log("tool", "").textContent = `View to model: ${text}`;
    return {};
  };
  bridge.oncalltool = async (p) => {
    const r = (await client.callTool(p)) as CallToolResult;
    if ((r.structuredContent as any)?.invoice) o.onResult?.(r);
    return r;
  };
  bridge.oninitialized = async () => {
    await bridge.sendToolInput({ arguments: SAMPLE_ARGS });
    await bridge.sendToolResult(result);
  };
  // Listen BEFORE the view loads: it sends ui/initialize as soon as its script runs.
  // The iframe's WindowProxy survives the srcdoc navigation, so the transport stays valid.
  await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
  frame.srcdoc = html;
}

export function start(o: HostOptions) {
  runHost(o).catch((e) => { $("status").textContent = `Error: ${(e as Error).message}`; console.error(e); });
}
