/**
 * Reference MCP Apps host.
 *
 * A minimal stand-in for a chat client so the invoice view can be exercised
 * and screenshotted locally: it runs the real browser OAuth flow (DCR + PKCE +
 * consent page), calls `create_invoice` as the model would, then renders the
 * tool's ui:// resource in a sandboxed iframe through the official AppBridge,
 * which forwards the view's tool calls back to the MCP server. Beside the
 * conversation it shows the customer's plan and usage, read with the server's
 * own account tools.
 */
import { Client, StreamableHTTPClientTransport, type CallToolResult, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { AppBridge, PostMessageTransport, getToolUiResourceUri } from "@modelcontextprotocol/ext-apps/app-bridge";
import { ICONS, type IconName } from "../../../dashboard/src/icons";
import { NAV, applyTheme, savedTheme } from "../../../dashboard/src/nav";

export interface HostOptions {
  mcpUrl: URL;
  /** Where the sign-in returns to: this page. */
  redirect: string;
  /** Where the console is, ending in a slash. */
  console: string;
  /** Replaces the redirect to the consent page. Resolves with the authorization code. */
  signIn?: (url: URL) => Promise<string | undefined>;
  openLink?: (url: string) => void;
  /** Show this earlier result instead of creating a new invoice. */
  resume?: CallToolResult;
  onResult?: (result: CallToolResult) => void;
  onNew?: () => void;
  onSignOut?: () => void;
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
    return { client_name: "Sample chat", redirect_uris: [this.o.redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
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
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const icon = (n: IconName) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n]}</svg>`;
const aud = (cents: number) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD", currencyDisplay: "code" }).format(cents / 100).replace(/^AUD\s*/, "A$");
const int = (n: number) => n.toLocaleString("en-AU");
const day = (iso: string) => new Date(iso).toLocaleDateString("en-AU", { day: "numeric", month: "short" });

/** The conversation follows new messages, but the page opens at its top. */
let follow = false;
const log = (who: "user" | "assistant" | "tool", html: string) => {
  const el = document.createElement("div");
  el.className = `msg ${who}`;
  el.innerHTML = html;
  $("chat").appendChild(el);
  if (follow) el.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  return el;
};

function shell(o: HostOptions) {
  const link = (id: string, label: string, i: IconName, current = false) => `<a href="${current ? "" : esc(`${o.console}#${id}`)}"${current ? ' aria-current="page"' : ""}><span class="ico">${icon(i)}</span>${label}</a>`;
  const logo = `<a class="logo" href="${esc(o.console)}" aria-label="Wattle, accounts"><img src="${esc(o.console)}favicon.svg" alt="">Wattle</a>`;
  $("host").innerHTML = `<aside class="side">${logo}<nav class="nav" aria-label="Main">${NAV.map((n) => link(n.id, n.label, n.icon)).join("")}${link("", "Assistant", "assistant", true)}</nav><div class="side-foot"><div class="nav">${link("settings", "Settings", "settings")}</div></div></aside>
  <main class="main">
    <div class="phone-bar">${logo}<a class="btn icon" href="${esc(o.console)}#settings" aria-label="Settings">${icon("settings")}</a></div>
    <header class="head"><div class="grow"><h1>Assistant</h1><p>Wattle's tools in a sample chat</p></div><div class="actions"><span id="status" class="pill" role="status">Connecting…</span><button id="out" class="btn" type="button">${icon("signout")}Sign out</button><button id="new" class="btn primary" type="button">${icon("plus")}New invoice</button></div></header>
    <div class="talk">
      <section class="card flush room" aria-label="Sample chat"><div class="card-head"><h2 class="chip"><span class="ico">${icon("assistant")}</span>Sample chat</h2></div>
        <div id="chat" aria-live="polite"></div>
        <div id="asks" class="asks" role="group" aria-label="Ask Wattle">${ASKS.map((a, i) => `<button class="btn sm" type="button" data-ask="${i}" disabled>${icon(a.icon)}${esc(a.label)}</button>`).join("")}</div>
      </section>
      <aside class="grid shop" aria-label="Plan and usage"><section id="plan" class="card hero"><div class="loading"><i></i><i></i><i></i></div></section><div id="products" class="grid"></div>
        <section class="card flush"><div class="card-head"><h2 class="chip"><span class="ico">${icon("tool")}</span>Tool calls</h2></div><ul id="calls" class="list"></ul></section></aside>
    </div>
    <footer class="muted small">Demo data. Estimates, not tax advice.</footer>
  </main>`;
  $("new").addEventListener("click", () => { o.onNew?.(); location.reload(); });
  $("out").addEventListener("click", () => { SESSION.forEach((k) => store.set(k, undefined)); o.onSignOut?.(); location.reload(); });
}
/** What a signed-in session keeps in the browser. */
export const SESSION = ["client", "tokens", "verifier", "discovery", "result"];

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

/** Questions a customer might ask, each answered by a real tool call. */
const ASKS: { label: string; say: string; icon: IconName; tool: string; args: Record<string, unknown> }[] = [
  { label: "GST in A$250", say: "How much GST is in $250?", icon: "percent", tool: "calculate_gst", args: { amount: 250, mode: "extract" } },
  { label: "Check an ABN", say: "Is 53 004 085 616 a real ABN?", icon: "search", tool: "check_abn", args: { abn: "53 004 085 616" } },
  { label: "Estimate my BAS", say: "Estimate my BAS: $48,400 in sales, $6,600 exported, $17,050 in costs and a $5,500 grinder.", icon: "calculator", tool: "estimate_bas", args: { transactions: [{ kind: "sale", amount: 48_400 }, { kind: "sale", amount: 6_600, category: "export" }, { kind: "purchase", amount: 17_050 }, { kind: "purchase", amount: 5_500, category: "capital" }] } },
  { label: "Cap extra calls at A$5", say: "Don't let extra calls cost me more than $5 a month.", icon: "shield", tool: "set_spend_limit", args: { limitAud: 5 } },
  { label: "Raise the cap to A$20", say: "Make that $20.", icon: "up", tool: "set_spend_limit", args: { limitAud: 20 } },
  { label: "Check my suppliers", say: "Check these supplier ABNs: 53 004 085 616, 12 345 678 901 and 51 824 753 556.", icon: "layers", tool: "check_abns_bulk", args: { abns: ["53 004 085 616", "12 345 678 901", "51 824 753 556"] } },
];

const row = (k: string, v: string, strong = false) => `<div${strong ? ' class="sum"' : ""}><dt>${esc(k)}</dt><dd class="num">${v}</dd></div>`;
const textOf = (r: CallToolResult) => (r.content?.[0] as { text?: string } | undefined)?.text ?? "";

const open = (url: string, label: string) => `<div class="actions"><button class="btn primary" type="button" data-open="${esc(url)}">${esc(label)}</button></div>`;

/** The answer, from the tool's structured result. */
function answer(tool: string, r: CallToolResult): string {
  const d = r.structuredContent as any;
  const summary = esc(textOf(r).split("\n\n")[0]);
  if (r.isError || !d) return `<p>${summary}</p>`;
  // The rest of the text is for the model: how to phrase the offer, and the link the buttons open.
  if (d.upgradeRequired) return `<p>${esc(textOf(r).match(/^.*?\.(?=\s|$)/s)?.[0])} ${d.requiredPlan === "business" ? "Business" : "Pro"} is ${aud(d.priceAudInclGst * 100).replace(/\.00$/, "")} a month.</p><div class="actions">${d.trialAvailable ? `<button class="btn primary" type="button" data-do="trial">Start ${esc(d.trialDays)}-day trial</button>` : ""}<button class="btn" type="button" data-do="${esc(d.requiredPlan)}">Get ${d.requiredPlan === "business" ? "Business" : "Pro"}</button></div>`;
  if (d.limitReached) return `<p>${esc(textOf(r).match(/^.*?until then\./s)?.[0])}</p>${open(d.raiseUrl, "Raise the limit")}`;
  if (tool === "set_spend_limit") return d.raiseUrl
    ? `<p>I can lower your limit, but only you can raise it. It stays at ${aud(d.limitCents)}.</p>${open(d.raiseUrl, `Raise it to ${aud(d.askedCents)}`)}`
    : `<p>${summary}</p>`;
  if (tool === "calculate_gst") return `<dl class="pairs">${row("Price", aud(d.exclusiveCents))}${row("GST", aud(d.gstCents))}${row("Total", aud(d.inclusiveCents), true)}</dl>`;
  if (tool === "estimate_bas") return `<dl class="pairs">${row("Total sales, G1", aud(d.G1_totalSalesCents))}${row("GST on sales, 1A", aud(d["1A_gstOnSalesCents"]))}${row("GST credits, 1B", aud(d["1B_gstOnPurchasesCents"]))}${row(d.position === "refund" ? "Refund" : "To pay", aud(d.netGstCents), true)}</dl><p class="muted small">An estimate, not lodgement advice.</p>`;
  const abns: any[] = tool === "check_abn" ? [d] : tool === "check_abns_bulk" ? d.results : [];
  if (abns.length) return `<ul class="abns">${abns.map((x) => `<li><span class="tile ${x.valid ? "good" : "bad"}">${icon(x.valid ? "check" : "x")}</span><div><b>${esc(x.record?.entityName ?? x.formatted ?? x.input)}</b><span class="muted small">${esc(x.record ? `${x.formatted}, ${x.record.status}${x.record.gstRegistered ? ", GST registered" : ""}` : x.valid ? "Valid, not in the sample register" : x.reason)}</span></div></li>`).join("")}</ul>`;
  return `<p>${summary}</p>`;
}

export async function runHost(o: HostOptions) {
  const client = await connect(o);
  $("status").classList.add("good");
  $("status").textContent = "Connected";

  /** Every metered call of this session, whether the chat or the invoice view made it. */
  const calls: { name: string; ms: number; r: CallToolResult }[] = [];
  const call = async (p: { name: string; arguments?: Record<string, unknown> }) => {
    const t = performance.now();
    const r = (await client.callTool(p)) as CallToolResult;
    calls.unshift({ name: p.name, ms: performance.now() - t, r });
    $("calls").innerHTML = calls.slice(0, 6).map((c) => { const d = c.r.structuredContent as any, no = d?.upgradeRequired || d?.limitReached || !!d?.raiseUrl; return `<li><div class="t"><b>${esc(c.name)}</b><span class="num">${Math.max(1, Math.round(c.ms))} ms</span></div><span class="pill ${no ? "warn" : c.r.isError ? "bad" : "good"}">${d?.upgradeRequired ? "Needs a plan" : no ? "Needs you" : c.r.isError ? "Failed" : "Served"}</span></li>`; }).join("");
    void account();
    return r;
  };
  const openLink = (url: string) => { if (o.openLink) o.openLink(url); else window.open(url, "_blank", "noopener"); };

  /** The customer's plan, usage and the plans on offer. */
  async function account() {
    const s = ((await client.callTool({ name: "account_status", arguments: {} })) as CallToolResult).structuredContent as any;
    if (!s) return;
    const x = s.extraCalls, trial = s.status === "trialing", total = s.callsIncluded + s.credits;
    $("plan").innerHTML = `<span class="pill">${icon("user")}Your plan</span><p class="big">${esc(s.planName)}${trial ? " trial" : ""}</p><div class="match"><div><span>Calls this month</span><b class="num">${int(s.callsUsed)} of ${int(total)}</b></div><div class="bar"><i style="width:${Math.min(100, (s.callsUsed / (total || 1)) * 100)}%"></i></div><p class="muted small">${trial && s.trialEndsAt ? `Trial until ${day(s.trialEndsAt)}` : `Resets ${day(s.resetsAt)}`}</p></div>${x && (x.charged || x.limitCents !== null) ? `<div class="match spend"><div><span>Extra calls</span><b class="num">${aud(x.spentCents)}${x.limitCents === null ? "" : ` of ${aud(x.limitCents)}`}</b></div>${x.limitCents === null ? "" : `<div class="bar"><i style="width:${x.limitCents ? Math.min(100, (x.spentCents / x.limitCents) * 100) : 0}%"></i></div>`}<p class="muted small">${x.limitCents === null ? "No spend limit" : "Spend limit set"}</p></div>` : ""}`;
    const rank = s.plans.findIndex((p: any) => p.id === s.plan);
    $("products").innerHTML = s.plans.map((p: any, i: number) => {
      const mine = i === rank && !trial;
      return `<article class="card product${i === rank ? " mine" : ""}"><span class="tile">${icon((["receipt", "zap", "layers"] as const)[i] ?? "zap")}</span><div class="t"><h3>${esc(p.name)}</h3><p class="muted small">${int(p.includedCalls)} calls a month</p></div><b class="price num">${aud(p.priceAudInclGst * 100).replace(/\.00$/, "")}</b>${i < rank ? "" : `<div class="actions">${mine ? `<span class="pill accent">${icon("check")}Current plan</span>` : `${p.id === "pro" && s.trialAvailable ? `<button class="btn primary sm" type="button" data-do="trial">Try it free</button>` : ""}<button class="btn sm" type="button" data-do="${esc(p.id)}">${i === rank ? "Keep" : "Upgrade to"} ${esc(p.name)}</button>`}</div>`}</article>`;
    }).join("");
  }
  const failed = (e: Error) => { $("status").className = "pill bad"; $("status").textContent = e.message; };
  $("host").addEventListener("click", async (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>("button[data-do], button[data-ask], button[data-open]");
    if (!b) return;
    if (b.dataset.open) { openLink(b.dataset.open); return; }
    b.disabled = true;
    follow = true;
    try {
      const ask = ASKS[Number(b.dataset.ask)];
      if (ask) {
        log("user", esc(ask.say));
        log("tool", `${icon("tool")}<code>${esc(ask.tool)}</code>`);
        const reply = log("assistant", "<p class=\"muted\">Working…</p>");
        try { reply.innerHTML = answer(ask.tool, await call({ name: ask.tool, arguments: ask.args })); } catch (x) { reply.innerHTML = `<p>${esc((x as Error).message)}</p>`; }
        reply.scrollIntoView({ block: "nearest" });
      } else if (b.dataset.do === "trial") {
        const r = (await client.callTool({ name: "start_trial", arguments: {} })) as CallToolResult;
        log("assistant", `<p>${esc(textOf(r))}</p>`);
        await account();
      } else {
        const r = (await client.callTool({ name: "upgrade_plan", arguments: { plan: b.dataset.do } })) as CallToolResult;
        openLink((r.structuredContent as any).url);
      }
    } catch (x) { failed(x as Error); } finally { b.disabled = false; }
  });
  // Back from the checkout tab: the plan may have changed.
  document.addEventListener("visibilitychange", () => { if (!document.hidden) account().catch(failed); });

  log("user", "Invoice Harbour Cafe for this week's order: 12 kg espresso blend at $42, 4 kg Ethiopian at $56, and 24 L oat milk at $3.20.");
  const { tools } = await client.listTools();
  const tool = tools.find((t) => t.name === "create_invoice")!;
  log("tool", `${icon("tool")}<code>create_invoice</code>`);
  const result = o.resume ?? (await call({ name: tool.name, arguments: SAMPLE_ARGS }));
  if (o.resume) await account();
  o.onResult?.(result);

  const uri = getToolUiResourceUri(tool)!;
  const res = await client.readResource({ uri });
  const html = (res.contents[0] as { text: string }).text;

  const frame = document.createElement("iframe");
  frame.className = "app";
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.title = "Invoice builder (MCP App)";
  const wrap = log("assistant", "<p>Here is the draft. Change a quantity or price if you need to.</p>");
  wrap.classList.add("app-wrap");
  wrap.appendChild(frame);

  const theme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const bridge = new AppBridge(null, { name: "reference-apps-host", version: "0.1.0" }, { openLinks: {}, serverTools: {}, logging: {}, updateModelContext: { text: {} } } as any, {
    hostContext: { theme: theme(), displayMode: "inline", locale: "en-AU" },
  } as any);
  bridge.onopenlink = async ({ url }) => { openLink(url); return {}; };
  bridge.onsizechange = ({ height }) => { if (height) frame.style.height = `${Math.min(height + 4, 1200)}px`; };
  bridge.onupdatemodelcontext = async (p: any) => {
    const text = p?.content?.[0]?.text;
    if (text) log("tool", icon("check")).append(text);
    return {};
  };
  bridge.oncalltool = async (p) => {
    const r = await call(p);
    if ((r.structuredContent as any)?.invoice) o.onResult?.(r);
    return r;
  };
  bridge.oninitialized = async () => {
    await bridge.sendToolInput({ arguments: SAMPLE_ARGS });
    await bridge.sendToolResult(result);
    $("asks").querySelectorAll("button").forEach((b) => { b.disabled = false; });
  };
  // Listen BEFORE the view loads: it sends ui/initialize as soon as its script runs.
  // The iframe's WindowProxy survives the srcdoc navigation, so the transport stays valid.
  await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
  frame.srcdoc = html;
}

/** Draw the page, then connect. `ready` can prepare the session first. */
export function start(o: HostOptions, ready: () => Promise<Partial<HostOptions> | void> = async () => {}) {
  applyTheme(savedTheme());
  shell(o);
  ready().then((more) => runHost({ ...o, ...more })).catch((e: Error) => { $("status").className = "pill bad"; $("status").textContent = `Error: ${e.message}`; console.error(e); });
}
