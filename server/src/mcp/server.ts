import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import type { Config } from "../config.js";
import { nowIso, type DB } from "../db.js";
import { callsUsed, compedBetween, getAccount, hasFunnelEvent, planSummary, startTrial, usageWindow, type Account } from "../accounts.js";
import { limitLink, metered, maybeActivate, resolveAccess, rulesFor, signUpgradeLink, trialOpen, type MeterContext } from "../billing/entitlements.js";
import { PLANS, TRIAL_DAYS, type PlanId } from "../billing/plans.js";
import { brandFor, resellerOf } from "../partners/partners.js";
import { setSpendLimit } from "../billing/subscriptions.js";
import { lookupAbn, SYNTHETIC_REGISTER } from "../domain/abn.js";
import { addGst, extractGst, fmtAud, dollarsToCents } from "../domain/gst.js";
import { buildInvoice, localDate, type Invoice } from "../domain/invoice.js";
import { estimateBas } from "../domain/bas.js";

export const INVOICE_VIEW_URI = "ui://wattle/invoice-builder.html";

const here = dirname(fileURLToPath(import.meta.url));
function loadInvoiceView(): string {
  // Built by `npm run build:ui` into a single self-contained HTML file.
  for (const p of [join(here, "../../dist-ui/invoice.html"), join(here, "../../../dist-ui/invoice.html")]) {
    if (existsSync(p)) return readFileSync(p, "utf8");
  }
  return `<!doctype html><html><body><p>Invoice view not built. Run <code>npm run build:ui</code>.</p></body></html>`;
}

const json = (data: unknown, summary: string): CallToolResult => ({
  content: [{ type: "text", text: summary }],
  structuredContent: data as Record<string, unknown>,
});

const LineSchema = z.object({
  description: z.string().min(1).max(300).describe("What was sold"),
  quantity: z.number().positive().max(1_000_000).default(1),
  unitPrice: z.number().nonnegative().max(100_000_000).describe("Unit price in AUD"),
  priceIncludesGst: z.boolean().default(false).describe("true if unitPrice already includes GST"),
  gstFree: z.boolean().default(false).describe("GST-free supply, e.g. basic food or some medical services"),
});

/**
 * Build the MCP server for ONE authenticated request. The server is stateless:
 * account, plan and brand are resolved from the access token every time, so a
 * plan change from a webhook applies on the very next tool call.
 */
export function buildMcpServer(cfg: Config, db: DB, account: Account | undefined, scopes: readonly string[] = ["wattle:tools"]): McpServer {
  const full = scopes.includes("wattle:tools"); // wattle:read never sees the tools that change something
  const brand = brandFor(db, account);
  const server = new McpServer(
    { name: "wattle-business-tools", title: `${brand} Business Tools`, version: "0.1.0", websiteUrl: cfg.publicUrl },
    {
      instructions:
        `${brand} gives Australian small businesses GST maths, ABN checks, tax invoices and BAS estimates. ` +
        "All amounts are AUD. When a tool result says upgradeRequired, relay the offer briefly and do not retry. " +
        "When it says limitReached, the user's own spend limit stopped the call: tell them, and never try to get around it. " +
        "Data in this demo is synthetic.",
    },
  );
  if (!account) return server; // auth middleware guarantees an account; defensive only.

  const ctx = (): MeterContext => ({ db, account: getAccount(db, account.id)!, publicUrl: cfg.publicUrl, linkSecret: cfg.linkSecret });

  server.registerTool(
    "calculate_gst",
    {
      title: "Calculate GST",
      description: "Add 10% GST to a price, or work out the GST inside a GST-inclusive price (1/11th).",
      inputSchema: z.object({
        amount: z.number().nonnegative().max(1e12).describe("Amount in AUD"),
        mode: z.enum(["add", "extract"]).describe("add: amount excludes GST. extract: amount includes GST."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ amount, mode }) =>
      metered(ctx(), "calculate_gst", "gst_calculator", () => {
        const b = mode === "add" ? addGst(dollarsToCents(amount)) : extractGst(dollarsToCents(amount));
        return json(
          { ...b, currency: "AUD" },
          `${fmtAud(b.exclusiveCents)} + GST ${fmtAud(b.gstCents)} = ${fmtAud(b.inclusiveCents)} incl. GST`,
        );
      }),
  );

  server.registerTool(
    "check_abn",
    {
      title: "Check an ABN",
      description:
        "Validate an Australian Business Number (checksum) and look it up on the business register: entity name, status and GST registration. Register data in this demo is synthetic.",
      inputSchema: z.object({ abn: z.string().max(40).describe("11-digit ABN, spaces allowed") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ abn }) =>
      metered(ctx(), "check_abn", "abn_lookup", () => {
        const r = lookupAbn(abn);
        const text = !r.valid
          ? `Not a valid ABN. ${r.reason}`
          : r.found
            ? `ABN ${r.formatted}: ${r.record.entityName} (${r.record.entityType}, ${r.record.state}), ${r.record.status}. ` +
              (r.record.gstRegistered ? `Registered for GST from ${r.record.gstFrom}.` : "Not registered for GST.")
            : `ABN ${r.formatted} passes the checksum but isn't in the register.`;
        return json(r, text);
      }),
  );

  server.registerTool(
    "check_abns_bulk",
    {
      title: "Check a supplier list",
      description: "Validate up to 100 ABNs at once, e.g. a supplier list before paying invoices. Business plan.",
      inputSchema: z.object({ abns: z.array(z.string().max(40)).min(1).max(100) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ abns }) =>
      metered(ctx(), "check_abns_bulk", "abn_bulk", () => {
        const results = abns.map((a) => ({ input: a, ...lookupAbn(a) }));
        const bad = results.filter((r) => !r.valid).length;
        return json({ results }, `${abns.length} ABNs checked: ${abns.length - bad} valid, ${bad} invalid.`);
      }),
  );

  if (full) registerAppTool(
    server,
    "create_invoice",
    {
      title: "Create a tax invoice",
      description:
        "Create an Australian tax invoice with GST per line, checked against ATO tax-invoice rules, and open it in an interactive editor. " +
        "Free plan invoices are drafts with a watermark; Pro removes it and can finalise and number invoices.",
      inputSchema: z.object({
        seller: z.object({ name: z.string().max(200), abn: z.string().max(40), email: z.string().max(254).optional() }),
        buyer: z.object({ name: z.string().max(200), abn: z.string().max(40).optional(), email: z.string().max(254).optional() }),
        lines: z.array(LineSchema).min(1).max(50),
        issueDate: z.iso.date().optional(),
        dueInDays: z.number().int().min(0).max(120).default(14),
        notes: z.string().max(500).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: INVOICE_VIEW_URI } },
    },
    async (args) =>
      metered(ctx(), "create_invoice", "invoice_create", () => {
        const a = getAccount(db, account.id)!;
        const access = resolveAccess(a, rulesFor(db, a.id));
        const id = `inv_${randomUUID().slice(0, 8)}`;
        const inv: Invoice = buildInvoice({ ...args, issueDate: args.issueDate ?? localDate(a.region) }, `DRAFT-${id.slice(4)}`);
        if (!access.features.invoice_unbranded.allowed) inv.watermark = `Draft · made with ${brand} Free`;
        db.prepare("INSERT INTO invoices (id, account_id, number, data, created_at) VALUES (?, ?, ?, ?, ?)").run(id, a.id, inv.number, JSON.stringify(inv), nowIso());
        maybeActivate(db, a.id);
        const canFinalize = access.features.invoice_finalize.allowed;
        return json(
          {
            invoiceId: id,
            invoice: inv,
            plan: access.plan,
            canFinalize,
            upgradeUrl: canFinalize || access.features.invoice_finalize.source.from !== "none" ? null : `${cfg.publicUrl}/billing/upgrade?t=${signUpgradeLink(cfg.linkSecret, a.id, "pro")}`,
            trialAvailable: !canFinalize && access.features.invoice_finalize.source.from === "none" && trialOpen(a, access, hasFunnelEvent(db, a.id, "trial_started")),
          },
          `${inv.title} ${inv.number} for ${inv.buyer.name}: ${fmtAud(inv.totals.inclusiveCents)} incl. GST ${fmtAud(inv.totals.gstCents)}. ` +
            (inv.compliance.ok ? "Meets ATO tax-invoice requirements." : `Needs attention: ${inv.compliance.issues.join(" ")}`) +
            (inv.watermark ? " This is a watermarked draft (Free plan)." : ""),
        );
      }),
  );

  // Callable from the invoice view ("Finalise" button) and by the model.
  if (full) registerAppTool(
    server,
    "finalize_invoice",
    {
      title: "Finalise an invoice",
      description: "Assign the next invoice number and lock a draft invoice so it can be sent. Pro plan.",
      inputSchema: z.object({ invoiceId: z.string().max(40) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: INVOICE_VIEW_URI, visibility: ["model", "app"] } },
    },
    async ({ invoiceId }) =>
      metered(ctx(), "finalize_invoice", "invoice_finalize", () => {
        const row = db.prepare("SELECT * FROM invoices WHERE id = ? AND account_id = ?").get(invoiceId, account.id) as
          | { id: string; data: string; status: string }
          | undefined;
        if (!row) return { content: [{ type: "text", text: "Invoice not found." }], isError: true };
        const inv = JSON.parse(row.data) as Invoice;
        if (!inv.compliance.ok) {
          return { content: [{ type: "text", text: `Fix these first: ${inv.compliance.issues.join(" ")}` }], isError: true };
        }
        // Finalising twice returns the same number: a tax invoice is never renumbered.
        if (row.status !== "final") {
          db.transaction(() => {
            const { invoice_seq } = db.prepare("UPDATE accounts SET invoice_seq = invoice_seq + 1 WHERE id = ? RETURNING invoice_seq").get(account.id) as { invoice_seq: number };
            inv.number = `INV-${String(invoice_seq).padStart(4, "0")}`;
            delete inv.watermark;
            db.prepare("UPDATE invoices SET status = 'final', number = ?, data = ? WHERE id = ?").run(inv.number, JSON.stringify(inv), invoiceId);
          })();
        }
        return json({ invoiceId, invoice: inv, plan: resolveAccess(getAccount(db, account.id)!, rulesFor(db, account.id)).plan, canFinalize: true, finalized: true }, `Finalised as ${inv.number}.`);
      }),
  );

  registerAppResource(
    server,
    "Invoice builder",
    INVOICE_VIEW_URI,
    { description: "Interactive tax-invoice preview and editor", _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } } },
    async () => ({ contents: [{ uri: INVOICE_VIEW_URI, mimeType: RESOURCE_MIME_TYPE, text: loadInvoiceView() }] }),
  );

  server.registerTool(
    "estimate_bas",
    {
      title: "Estimate this quarter's BAS",
      description: "Estimate GST on sales (1A), GST credits on purchases (1B) and the net amount payable or refundable for a BAS period. Pro plan.",
      inputSchema: z.object({
        transactions: z
          .array(
            z.object({
              kind: z.enum(["sale", "purchase"]),
              amount: z.number().min(-1e12).max(1e12).describe("GST-inclusive amount in AUD"),
              category: z.enum(["taxable", "gst_free", "export", "input_taxed", "capital"]).default("taxable"),
            }),
          )
          .min(1)
          .max(5000),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ transactions }) =>
      metered(ctx(), "estimate_bas", "bas_estimate", () => {
        const e = estimateBas(transactions);
        return json(
          e,
          `BAS estimate: GST on sales ${fmtAud(e["1A_gstOnSalesCents"])}, GST credits ${fmtAud(e["1B_gstOnPurchasesCents"])}, ` +
            `net ${e.position} ${fmtAud(e.netGstCents)}. An estimate for planning, not lodgement advice.`,
        );
      }),
  );

  // Account tools are never metered or gated: checking your plan must always work.
  server.registerTool(
    "account_status",
    {
      title: "My plan and usage",
      description: "Show the current plan, tool calls used this month, trial status and upgrade options.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const a = getAccount(db, account.id)!;
      const access = resolveAccess(a, rulesFor(db, a.id));
      const w = usageWindow(a);
      const s = planSummary(a, access, callsUsed(db, a), compedBetween(db, a.id, w.start, w.end));
      const x = resellerOf(db, a) ? null : s.extraCalls; // a reseller's client never sees our prices
      const trialAvailable = trialOpen(a, access, hasFunnelEvent(db, a.id, "trial_started"));
      const text =
        `Plan: ${s.planName}${s.status === "trialing" ? ` (trial until ${s.trialEndsAt?.slice(0, 10)})` : ""}. ` +
        `${s.callsUsed} of ${s.callsIncluded.toLocaleString("en-AU")} ${s.hardCap ? "" : "included "}calls used, resets ${s.resetsAt.slice(0, 10)}.` +
        (x?.charged ? ` Extra calls cost ${fmtAud(x.spentCents)} so far, ${x.limitCents === null ? "with no limit" : `limit ${fmtAud(x.limitCents)}`}.` : "") +
        (s.credits ? ` ${s.credits.toLocaleString("en-AU")} extra calls in credit.` : "") +
        (trialAvailable ? ` A free ${TRIAL_DAYS}-day Pro trial is available (start_trial).` : "");
      return json({ ...s, extraCalls: x, trialAvailable, plans: Object.values(PLANS).map(({ id, name, monthlyCents, includedCalls, pitch }) => ({ id, name, priceAudInclGst: monthlyCents / 100, includedCalls, pitch })) }, text);
    },
  );

  if (full) server.registerTool(
    "start_trial",
    {
      title: "Start a free Pro trial",
      description: `Start a ${TRIAL_DAYS}-day Pro trial. No card needed. Only call this when the user agrees to start a trial.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const a = getAccount(db, account.id)!;
      if (hasFunnelEvent(db, a.id, "trial_started")) return json({ started: false }, "This account has already used its free trial.");
      const { plan } = resolveAccess(a, rulesFor(db, a.id));
      if (plan !== "free") return json({ started: false }, `Already on ${PLANS[plan].name}.`);
      if (a.status === "past_due") return json({ started: false }, `A ${PLANS[a.plan].name} payment is overdue. Pay it with upgrade_plan and the plan carries on.`);
      const t = startTrial(db, a.id);
      return json({ started: true, trialEndsAt: t.trial_ends_at }, `Pro trial started. It runs until ${t.trial_ends_at!.slice(0, 10)}. No card needed. Pro tools work now.`);
    },
  );

  if (full) server.registerTool(
    "set_spend_limit",
    {
      title: "Limit what extra calls may cost",
      description:
        "Set the most that calls above the plan's allowance may cost in one billing period, in AUD incl. GST. 0 means never pay for extra calls. " +
        "This can set or lower a limit. Raising one needs the user: the result then has a link for them to open.",
      inputSchema: z.object({ limitAud: z.number().min(0).max(10_000).describe("e.g. 5 for A$5.00") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limitAud }) => {
      const a = getAccount(db, account.id)!, cents = dollarsToCents(limitAud), now = a.spend_limit_cents ?? null;
      const seller = resellerOf(db, a);
      if (seller) return json({ changed: false, limitCents: null }, `${seller} pays for this account's calls, so there is no limit to set.`);
      if (now !== null && cents > now) {
        const raiseUrl = limitLink(ctx(), a.id, cents);
        return json({ changed: false, limitCents: now, askedCents: cents, raiseUrl }, `The limit stays at ${fmtAud(now)}. Only the user can raise it to ${fmtAud(cents)}: ${raiseUrl}\n\n(Assistant: give the user the link. Do not open it yourself.)`);
      }
      if (cents !== now) setSpendLimit(db, a.id, undefined, cents, "assistant");
      const { billedPlan } = resolveAccess(a, rulesFor(db, a.id));
      return json(
        { changed: cents !== now, limitCents: cents, chargedNow: billedPlan !== "free" },
        `Extra calls stop at ${fmtAud(cents)} per billing period.` + (billedPlan === "free" ? " Nothing is charged for calls on the current plan; the limit counts from the first paid period." : ""),
      );
    },
  );

  if (full) server.registerTool(
    "upgrade_plan",
    {
      title: "Get an upgrade link",
      description: "Get a secure one-click checkout link for a paid plan. Prices are AUD incl. GST.",
      inputSchema: z.object({ plan: z.enum(["pro", "business"]).default("pro") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ plan }) => {
      const p = PLANS[plan as PlanId];
      const url = `${cfg.publicUrl}/billing/upgrade?t=${signUpgradeLink(cfg.linkSecret, account.id, p.id)}`;
      return json({ plan: p.id, priceAudInclGst: p.monthlyCents / 100, url }, `${p.name}: ${fmtAud(p.monthlyCents)}/month incl. GST. ${p.pitch} Checkout: ${url}`);
    },
  );

  server.registerResource(
    "synthetic-abn-register",
    "wattle://register/sample-abns",
    { title: "Sample ABNs (synthetic)", description: "Fictional businesses with checksum-valid ABNs for trying the tools", mimeType: "application/json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(SYNTHETIC_REGISTER, null, 2) }] }),
  );

  return server;
}
