/**
 * Invoice builder: an MCP App view.
 *
 * The host (Claude) renders this in a sandboxed iframe next to the
 * `create_invoice` tool result. It receives the tool input and result over
 * postMessage, lets the user tweak quantities and prices, and calls server
 * tools back through the host: `finalize_invoice`, and on the Free plan
 * `start_trial`. That makes the upgrade a button inside the conversation.
 */
import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";

interface Line { description: string; quantity: number; unitPriceCents: number; gstFree: boolean; exclusiveCents: number; gstCents: number; inclusiveCents: number }
interface Invoice {
  title: string; number: string; issueDate: string; dueDate: string;
  seller: { name: string; abnFormatted: string; email?: string };
  buyer: { name: string; abn?: string; email?: string };
  lines: Line[]; totals: { exclusiveCents: number; gstCents: number; inclusiveCents: number };
  notes?: string; compliance: { ok: boolean; issues: string[] }; watermark?: string;
}
interface Result { invoiceId: string; invoice: Invoice; plan: string; canFinalize: boolean; upgradeUrl?: string | null; trialAvailable?: boolean; finalized?: boolean }
interface Upgrade { upgradeRequired: true; requiredPlan: string; priceAudInclGst: number; trialAvailable: boolean; trialDays: number; upgradeUrl: string }

const root = document.getElementById("root")!;
const aud = (c: number) =>
  `${c < 0 ? "-" : ""}A$${(Math.abs(c) / 100).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

let state: { result?: Result; input?: Record<string, any>; dirty: boolean; busy: boolean; status: string; upgrade?: Upgrade } = { dirty: false, busy: false, status: "" };

const app = new App({ name: "wattle-invoice-builder", version: "0.1.0" });

function applyContext(ctx?: McpUiHostContext) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

/** Same rounding as the server: per line, to the cent, GST = 10% or 1/11th of inclusive. */
function reprice(l: Line, priceIncludesGst: boolean): Line {
  const gross = Math.round(l.unitPriceCents * l.quantity);
  if (l.gstFree) return { ...l, exclusiveCents: gross, gstCents: 0, inclusiveCents: gross };
  if (priceIncludesGst) { const g = Math.round(gross / 11); return { ...l, exclusiveCents: gross - g, gstCents: g, inclusiveCents: gross }; }
  const g = Math.round(gross * 0.1);
  return { ...l, exclusiveCents: gross, gstCents: g, inclusiveCents: gross + g };
}

function render() {
  const r = state.result;
  if (!r) { root.innerHTML = `<p class="muted">Waiting for invoice data…</p>`; return; }
  const inv = r.invoice;
  const t = inv.lines.reduce((a, l) => ({ ex: a.ex + l.exclusiveCents, gst: a.gst + l.gstCents, inc: a.inc + l.inclusiveCents }), { ex: 0, gst: 0, inc: 0 });
  const editable = !r.finalized;
  root.innerHTML = `
  <section class="sheet">
    ${inv.watermark ? `<div class="watermark"><span>${esc(inv.watermark)}</span></div>` : ""}
    <div class="head">
      <div><h1>${esc(inv.title)}</h1><div class="muted num">${esc(inv.number)}</div></div>
      <div class="meta num">Issued ${esc(inv.issueDate)}<br>Due ${esc(inv.dueDate)}</div>
    </div>
    <div class="parties">
      <div><div class="label">From</div><b>${esc(inv.seller.name)}</b>ABN ${esc(inv.seller.abnFormatted)}${inv.seller.email ? `<br>${esc(inv.seller.email)}` : ""}</div>
      <div><div class="label">Bill to</div><b>${esc(inv.buyer.name)}</b>${inv.buyer.abn ? `ABN ${esc(inv.buyer.abn)}` : ""}${inv.buyer.email ? `${inv.buyer.abn ? "<br>" : ""}${esc(inv.buyer.email)}` : ""}</div>
    </div>
    <table>
      <thead><tr><th>Description</th><th class="r">Qty</th><th class="r">Unit price</th><th class="r hide">GST</th><th class="r">Amount</th></tr></thead>
      <tbody>
        ${inv.lines.map((l, i) => `<tr>
          <td>${esc(l.description)} ${l.gstFree ? `<span class="tag">GST-free</span>` : ""}</td>
          <td class="r" style="width:70px">${editable ? `<input class="r num" data-i="${i}" data-k="quantity" type="text" inputmode="numeric" value="${l.quantity}" aria-label="Quantity, line ${i + 1}">` : l.quantity}</td>
          <td class="r" style="width:120px">${editable ? `<input class="r num" data-i="${i}" data-k="unitPrice" type="text" inputmode="decimal" value="${(l.unitPriceCents / 100).toFixed(2)}" aria-label="Unit price, line ${i + 1}">` : aud(l.unitPriceCents)}</td>
          <td class="r num hide">${aud(l.gstCents)}</td>
          <td class="r num">${aud(l.inclusiveCents)}</td></tr>`).join("")}
      </tbody>
    </table>
    <div class="foot"><div class="checks">${inv.compliance.ok
      ? `<span class="ok">Meets ATO tax-invoice requirements</span>`
      : `<b>Fix before sending:</b><ul>${inv.compliance.issues.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`}</div>
    <div class="totals num">
      <div><span>Subtotal (ex GST)</span><span>${aud(t.ex)}</span></div>
      <div><span>GST</span><span>${aud(t.gst)}</span></div>
      <div class="grand"><span>Total (AUD)</span><span>${aud(t.inc)}</span></div>
    </div></div>
  </section>
  ${state.upgrade ? upsell(state.upgrade) : ""}
  <div class="bar">
    ${r.finalized ? `<span class="status done">Finalised as ${esc(inv.number)}</span>` : state.upgrade ? "" : `<button id="finalize" ${state.busy ? "disabled" : ""}>${state.dirty ? "Save and finalise" : "Finalise invoice"}</button>`}
    <span class="status">${esc(state.status)}</span>
  </div>`;
  root.querySelectorAll<HTMLInputElement>("input[data-i]").forEach((el) => el.addEventListener("change", onEdit));
  root.querySelector("#finalize")?.addEventListener("click", finalize);
  root.querySelector("#trial")?.addEventListener("click", startTrial);
  root.querySelector("#upgrade")?.addEventListener("click", () => app.openLink({ url: state.upgrade!.upgradeUrl }));
}

function upsell(u: Upgrade) {
  return `<div class="upsell" role="status">
    <p><b>Finalising is a Pro feature.</b> ${u.trialAvailable ? `Try Pro free for ${u.trialDays} days, no card needed.` : `Pro is ${aud(u.priceAudInclGst * 100)}/month incl. GST.`}</p>
    ${u.trialAvailable ? `<button id="trial">Start free trial</button>` : ""}
    <button id="upgrade" class="${u.trialAvailable ? "ghost" : ""}">Upgrade to Pro</button>
  </div>`;
}

function onEdit(e: Event) {
  const el = e.target as HTMLInputElement;
  const r = state.result!;
  const i = Number(el.dataset.i);
  // text inputs (not type=number) so the browser never re-formats 42.00 as "42,00"
  const v = Math.max(0, Number(el.value.replace(",", ".")) || 0);
  const line = { ...r.invoice.lines[i] };
  if (el.dataset.k === "quantity") line.quantity = v; else line.unitPriceCents = Math.round(v * 100);
  const incl = !!state.input?.lines?.[i]?.priceIncludesGst;
  r.invoice.lines[i] = reprice(line, incl);
  state.dirty = true;
  render();
}

async function call(name: string, args: Record<string, unknown>) {
  const res = await app.callServerTool({ name, arguments: args });
  const sc = res.structuredContent as any;
  if (sc?.upgradeRequired) { state.upgrade = sc as Upgrade; return null; }
  if (res.isError) throw new Error((res.content?.[0] as any)?.text ?? "Tool failed");
  return sc;
}

async function finalize() {
  if (!state.result) return;
  state.busy = true; state.status = "Working…"; render();
  try {
    let id = state.result.invoiceId;
    if (state.dirty && state.input) {
      // Re-create from the edited lines so the server re-runs every check.
      const lines = state.result.invoice.lines.map((l, i) => ({ ...state.input!.lines[i], quantity: l.quantity, unitPrice: l.unitPriceCents / 100 }));
      const created = await call("create_invoice", { ...state.input, lines });
      if (!created) return;
      state.input = { ...state.input, lines };
      state.result = created; id = created.invoiceId; state.dirty = false;
    }
    const done = await call("finalize_invoice", { invoiceId: id });
    if (done) {
      state.result = { ...state.result, ...done };
      state.upgrade = undefined;
      state.status = "";
      await app.updateModelContext({ content: [{ type: "text", text: `The user finalised invoice ${done.invoice.number} (${aud(done.invoice.totals.inclusiveCents)} incl. GST).` }] }).catch(() => {});
    } else state.status = "";
  } catch (err) {
    state.status = (err as Error).message;
  } finally {
    state.busy = false; render();
  }
}

async function startTrial() {
  state.busy = true; state.status = "Starting trial…"; render();
  try {
    await app.callServerTool({ name: "start_trial", arguments: {} });
    state.upgrade = undefined;
    state.busy = false;
    await finalize();
  } catch (err) {
    state.status = (err as Error).message; state.busy = false; render();
  }
}

app.ontoolinput = (p) => { state.input = p.arguments as Record<string, any>; };
app.ontoolresult = (p) => {
  const sc = p.structuredContent as any;
  if (sc?.upgradeRequired) { state.upgrade = sc; render(); return; }
  if (sc?.invoice) {
    // Free plan: no banner up front. The server gates `finalize_invoice`, and the
    // offer appears only when the user actually reaches for the paid feature.
    state.result = sc as Result;
    render();
  }
};
app.onhostcontextchanged = (ctx) => applyContext(ctx);

await app.connect();
applyContext(app.getHostContext());
render();
