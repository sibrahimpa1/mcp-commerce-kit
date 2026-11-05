# MCP Commerce Kit: launching a paid MCP product in the Claude ecosystem

A working reference for the commercial side of an MCP product: how it gets **discovered → trialled → adopted → monetised → scaled**. The product is **Wattle**, a remote MCP server for Australian small businesses (GST, ABN checks, ATO-compliant tax invoices, BAS estimates) with an interactive **MCP App**. Around it sits everything that turns a server into a business: **OAuth 2.1** the way Claude connectors use it, **plan entitlements checked on every tool call**, **upgrade offers that appear inside the conversation**, **per-call metering and Stripe billing in AUD with GST**, an **AI-agency partner channel** (reseller and referral, white-label), **Claude Code plugin + marketplace packaging**, and a **GTM dashboard with a pricing simulator**.

Built with **TypeScript, the MCP TypeScript SDK v2 (spec 2026-07-28), MCP Apps (`@modelcontextprotocol/ext-apps`), Express, Node's built-in SQLite, Stripe (test mode), React and Recharts**. One command starts it, and it runs fully offline with no Stripe or Claude keys.

![The MCP App inside a chat: a Free-plan draft invoice, and the in-chat offer that appears when the user reaches for a Pro feature](docs/screenshots/mcp-app-paywall.png)

> All data is **synthetic** (fictional businesses with checksum-valid ABNs and a seeded six-month launch history). Stripe runs in **test mode only**; live keys are refused at startup. GST/BAS outputs are planning estimates, not tax advice.

---

## The problem

Building an MCP server is the easy part. Selling one is where most teams stall, because the funnel runs through someone else's product:

1. **Discovery** happens in a directory or a plugin marketplace, inside Claude, not on your website.
2. **The trial** starts with an OAuth screen in the middle of a conversation. Every extra field costs installs.
3. **Adoption** happens one tool call at a time, so you only learn whether the product was useful from usage events.
4. **Monetisation** has to happen without breaking the chat: a paywall that throws an error makes the model apologise and the user leave.
5. **Scale** often comes through AI agencies that deploy tools for their clients, and they need wholesale pricing, sub-accounts and their own brand.

This repo implements each of those steps in code, measures them, and shows the trade-offs behind the choices.

## The funnel, and what implements each stage

```mermaid
flowchart LR
    D["<b>Discovered</b><br/>Claude directory listing<br/>Claude Code plugin + marketplace<br/>custom connector URL<br/>agency provisioning"]
    T["<b>Trialled</b><br/>401 → RFC 9728 discovery<br/>OAuth 2.1 + PKCE, CIMD/DCR<br/>email-only consent<br/>Free plan, no card"]
    A["<b>Adopted</b><br/>useful free tools<br/>interactive MCP App<br/>activation = 3 calls / 2 tools<br/>or a first invoice"]
    M["<b>Monetised</b><br/>entitlement check per call<br/>friendly upgrade result<br/>no-card 14-day trial<br/>one-click checkout link<br/>Stripe webhook → plan"]
    S["<b>Scaled</b><br/>metered usage + overage<br/>agency reseller / referral<br/>white-label connector name<br/>AU → NZ → UK"]
    D --> T --> A --> M --> S
```

| Stage | Seeded result (6 months, 1,987 installs) | Where in code |
| --- | --- | --- |
| Installed → first tool call | 80% | [`oauth/authServer.ts`](server/src/oauth/authServer.ts) |
| First call → activated | 55% (43.6% of installs) | [`billing/entitlements.ts`](server/src/billing/entitlements.ts) `maybeActivate` |
| Activated → trial | 40% | `start_trial` tool, [`mcp/server.ts`](server/src/mcp/server.ts) |
| Finished trial → paid | 33.1% | [`billing/stripe.ts`](server/src/billing/stripe.ts) `applyStripeEvent` |
| Install → paid | 7.4%, ARPA A$34.20, MRR A$4,959 | [`gtm/metrics.ts`](server/src/gtm/metrics.ts) |

Every funnel event, from synthetic history or a live sign-in, lands in the same table. Connect a client and your own events show up on the dashboard within five seconds.

## Architecture

```mermaid
flowchart LR
    subgraph Clients
        C1[Claude connector]
        C2[Claude Code plugin]
        C3[Any MCP client]
    end
    subgraph Server["Wattle server (Express, one process)"]
        PRM["/.well-known/oauth-protected-resource<br/>/.well-known/oauth-authorization-server"]
        AS["OAuth 2.1 AS<br/>/oauth/authorize · token · register<br/>PKCE S256 · CIMD · DCR · RFC 8707 · RFC 9207"]
        BA["requireBearerAuth<br/>audience = /mcp"]
        MCP["/mcp Streamable HTTP<br/>stateless, one McpServer per request<br/>9 tools + ui:// MCP App"]
        ENT["Entitlements + metering<br/>plan · quota · features · trial"]
        BILL["Billing<br/>Stripe test mode or demo<br/>checkout · meter events · webhook"]
        PART["/partner/v1<br/>sub-accounts · statements"]
        GTM["/api/gtm<br/>funnel · MRR · usage · simulator"]
    end
    DB[("SQLite (node:sqlite)<br/>accounts · tokens · usage<br/>funnel · revenue · ledger")]
    ST[[Stripe API<br/>test mode]]
    DASH[GTM dashboard<br/>React + Recharts]

    C1 & C2 & C3 -->|401 → discover| PRM --> AS
    C1 & C2 & C3 -->|Bearer token| BA --> MCP --> ENT
    ENT --> BILL --> ST
    ST -->|signed webhook| BILL
    AS & ENT & BILL & PART & GTM --> DB
    DASH --> GTM
```

**One tool call, end to end.** The client calls `/mcp` without a token and gets `401` with `WWW-Authenticate: Bearer resource_metadata=…`. It reads the protected resource metadata, finds the authorization server, identifies itself with a Client ID Metadata Document (or registers through DCR), runs PKCE with `resource=<server>/mcp`, and the user signs in with an email. The resulting access token is bound to `/mcp` as its audience and stored hashed. On every call the server rebuilds the `McpServer` for the token's account, so a plan change from a webhook applies on the next call, with no reconnect and no cache to invalidate. Each tool runs inside `metered()`: decide (plan, feature, quota, trial) → run or return an upgrade offer → record the usage event → update the funnel.

## Walkthrough

### 1. Discovery and install

Three ways in, all pointing at the same server:

| Door | How | Who it suits |
| --- | --- | --- |
| **Claude directory / custom connector** | Paste `https://<host>/mcp` in Settings → Connectors | Business users in Claude web and desktop |
| **Claude Code plugin marketplace** | `/plugin marketplace add sibrahimpa1/mcp-commerce-kit` then `/plugin install wattle-business-tools@wattle-tools` | Developers, agencies, teams that share a setup |
| **Agency provisioning** | `POST /partner/v1/clients`, and the client signs in with that email | Clients of an AI agency |

The plugin ([`plugin/`](plugin)) bundles the remote connector ([`.mcp.json`](plugin/.mcp.json), `type: http`, URL configurable through `userConfig` for self-hosting and white-label partners) and **two skills**. `au-small-business` teaches Claude which tool fits and the GST rules, and tells it how to handle an `upgradeRequired` result politely: offer the trial first, share the link once, never retry. `bas-quarter-close` is a guided quarter-end workflow. It passes `claude plugin validate --profile directory` (the Anthropic directory submission checks) on Claude Code 2.1.318 with nothing to report. That includes the privacy policy, terms, support link, icon and README the directory requires.

![Install page: connector URL, plugin commands, plans and the partner API](docs/screenshots/dashboard-connect.png)

### 2. Trial: OAuth with as little friction as possible

![Consent screen: one field, Free plan, no card](docs/screenshots/oauth-consent.png)

The consent page asks for one thing, an email. Signing in creates a Free account and records the `installed` event with the client that connected. In production this page would delegate to an IdP (Google, Microsoft or a magic link). The OAuth mechanics stay as they are.

### 3. Adoption: tools worth calling, and an MCP App

`create_invoice` declares `_meta.ui.resourceUri = ui://wattle/invoice-builder.html`. The host renders that `text/html;profile=mcp-app` resource in a sandboxed iframe, sends it the tool input and result, and forwards the view's own tool calls back to the server. The view is a single self-contained HTML file (Vite + `vite-plugin-singlefile`), because hosts give Apps no network access. It shows a checked tax invoice (GST per line, GST-free lines, the ATO's A$1,000 buyer-identity rule, a seller who isn't GST-registered), lets the user edit quantities and prices, and calls `finalize_invoice` when they press **Finalise**.

![The MCP App rendering a tax invoice](docs/screenshots/mcp-app-invoice.png)

### 4. Monetisation: the paywall is a tool result, not an error

When a Free user reaches for a Pro feature, or uses up the 50 free calls, the tool returns a **normal result**:

```json
{
  "upgradeRequired": true, "reason": "feature", "feature": "invoice_finalize",
  "currentPlan": "free", "requiredPlan": "pro", "priceAudInclGst": 29,
  "trialAvailable": true, "trialDays": 14,
  "upgradeUrl": "https://<host>/billing/upgrade?t=<signed, 24h>"
}
```

The text content tells the model what to say: one or two sentences, trial first, don't retry. The App shows the same offer as buttons. **Start free trial** calls `start_trial` through the host (no card, Pro for 14 days), and the original action then succeeds in the same view:

![After the trial starts, the same invoice is finalised as INV-0001 without leaving the chat](docs/screenshots/mcp-app-finalised.png)

The upgrade link is HMAC-signed and identifies the account, so checkout needs no second login. It goes to Stripe Checkout in test mode, or to the demo checkout below when no Stripe key is set. Prices are GST-inclusive with the GST broken out, and the ABN field feeds the tax invoice:

![Checkout with AUD, GST breakdown and ABN](docs/screenshots/checkout.png)

Payment confirmation is **only** trusted from a signed webhook. Demo mode builds Stripe-shaped `checkout.session.completed` and `invoice.paid` events, signs them with the webhook secret, and sends them through the same `constructEvent` verifier and `applyStripeEvent` handler that real Stripe deliveries use. Events are idempotent by id, and `invoice.payment_failed` starts a 7-day grace period, so a card problem never breaks a conversation halfway through a task.

### 5. Scale: metering, partners, markets

- **Per-call metering.** Every attempt is logged: served, gated or over quota, so paywall demand is visible and not only served demand. Billable calls are flushed once a minute as Stripe **Billing Meter** events, keyed for idempotency. Graduated metered prices (first 1,000 calls free on Pro, then 2¢) let Stripe compute overage.
- **Agency partners.** `POST /partner/v1/clients` provisions a sub-account. **Resellers** buy at 30% off retail, bill the client themselves, and can **white-label** the connector name the client sees on the consent screen and in `serverInfo`. Their clients go live with no checkout at all. **Referral** partners send the client to us to pay retail and earn 20% of net revenue for 12 months. Monthly settlement lines are written to `partner_ledger`, and `GET /partner/v1/statement` returns them.

![Channel conversion, MRR by channel, partner settlement and per-client economics](docs/screenshots/dashboard-channels.png)

## Friction points, and how each one is reduced

| Friction | Typical failure | What this implementation does |
| --- | --- | --- |
| **Auth: registration** | Manual client setup, or DCR clients piling up in the AS | Client ID Metadata Documents first (spec 2026-07-28 *SHOULD*), with SSRF guards (https only, no private hosts, 16 KB cap, 5 s timeout, no redirects). DCR is kept for older clients |
| **Auth: sign-in** | A long sign-up form opens in the middle of a chat | One field (email), Free plan, no card. The account is created on first consent |
| **Auth: token safety** | A token for one server gets replayed against another | RFC 8707 `resource` on authorize and token; tokens audience-bound to `/mcp` and checked by `requireBearerAuth({ expectedResource })`; RFC 9207 `iss` on redirects; rotating refresh tokens, with **reuse revoking the whole grant**; codes are single-use and burned even on a failed exchange |
| **Entitlement: errors** | `isError: true` → the model apologises, retries or gives up | A gated call returns a *successful* tool result with a structured offer and instructions to the model |
| **Entitlement: stale plans** | The user upgrades but the tools stay locked until they reconnect | Stateless server: the plan is resolved from the DB on every request |
| **Entitlement: trial abuse** | Unlimited trials | One trial per account (the funnel event is unique), and the Free quota is a hard cap |
| **Payment: context switch** | "Go to our website, log in, find billing" | A signed one-click link carries the account; checkout is prefilled; the webhook activates the plan; the chat continues |
| **Payment: local expectations** | USD prices, GST added at the last step, no ABN on the invoice | AUD, GST-inclusive prices with GST shown separately, an inclusive 10% GST tax rate in Stripe, and ABN collection at checkout |
| **Payment: dunning** | A failed card locks the user out mid-task | `past_due` keeps the paid plan for 7 days |

## Pricing and packaging decisions

| Decision | Why | Trade-off the simulator shows |
| --- | --- | --- |
| **Free: 50 calls/month**, GST + ABN + draft invoices | Enough to reach activation (seeded free users: median 9 calls a month, mean 15) without giving away the monthly workflow | A bigger quota lifts activation (diminishing, `1−e^(−q/30)`) but removes paywall pressure (`e^(−Δq/120)`). At 100 calls activation rises 43.6% → 51.8%, yet month-12 MRR falls ~A$0.6k |
| **Pro A$29, Business A$79**, incl. GST | Under the A$30–35 mental bracket for SMB SaaS; Business is anchored by bulk ABN checks for bookkeepers | At A$39, ARPA rises A$8.71 but month-12 MRR falls ~A$2.2k (elasticity −1.1) |
| **Graduated usage** (1,000 included, then 2¢) | Heavy months never feel like a penalty; overage is a tail, not the main revenue line | Overage revenue is elastic: users ration calls when the price per call is high |
| **14-day no-card reverse trial**, offered at the paywall | The trial starts when the user wants a Pro feature, which is when conversion is highest | Removing the trial costs ~A$9.5k of month-12 MRR (conversion ×0.55). Longer than 14 days loses urgency |
| **Feature gates on outputs** (finalising, BAS) rather than inputs | Users see the value before they hit the gate | Some users take the watermarked draft and stop there. 23.5% of users who saw a prompt started a trial or paid |

![Pricing simulator: Pro at A$39 with 100 free calls vs today's price book](docs/screenshots/dashboard-simulator.png)

The simulator ([`gtm/simulator.ts`](server/src/gtm/simulator.ts)) is a 12-month cohort model. Its baseline is **calibrated from the observed funnel**: current paying base, last 30 days' installs and partner mix, measured activation, trial and churn rates. So "no change" reproduces today, and every lever moves rates through an explicit response curve that is listed on the page. The curves are assumptions for the launch tests to measure, not facts, and unit tests pin their direction.

## Channel strategy: direct vs agency

| | Claude directory / plugin | Direct | Referral agency | Reseller agency |
| --- | --- | --- | --- | --- |
| Install → paid (seed) | 6.1% | 4.7% | 21.9% (agency, blended) | (same) |
| Our net per A$29 Pro client | A$26.36 | A$26.36 | A$21.09 (yr 1) | A$18.45 |
| Who owns billing | Us | Us | Us | Agency |
| Checkout friction | In-chat link | In-chat link | In-chat link | **None** (agency pays) |
| Brand | Wattle | Wattle | Wattle | **Agency white-label** |

Agency clients activate at 66% vs 44% from the directory, because someone sets them up. That conversion lift pays for the payout. Resellers trade margin for distribution and remove payment friction entirely. Referrers keep us on the invoice and in the customer relationship, which matters for expansion revenue. A reasonable launch mix: directory + direct for reach, **5–10 referral agencies** in month 2, and **2–3 reseller agencies** once support load is known.

## Launch test plan: Australia first, then international

| Phase | Market and channel | Hypothesis | Metric and pass gate | Instrumented by |
| --- | --- | --- | --- | --- |
| **0. Private beta** (2 wks) | 20 AU businesses via 2 bookkeepers | Activation definition predicts retention | ≥ 60% of activated accounts active in week 2 | `activated` + `first_call` events |
| **1. AU soft launch** (wks 1–5) | Claude directory listing, custom connector, plugin marketplace | Free → activation works without hand-holding | Install → first call ≥ 70%; activation ≥ 35% | Funnel page |
| **2. Paywall placement test** (wks 3–6) | AU, split by account | Gating *finalise* beats gating *create* | Prompt → trial/paid ≥ 20% with no fall in activation | `upgrade_prompt` meta `feature` |
| **3. Price test** (wks 6–10) | AU new accounts: A$29 vs A$35 | Elasticity is milder than the −1.1 assumption | Revenue per install higher at A$35 at 90% confidence | Replace the simulator curve with the measured one |
| **4. Agency channel** (from wk 6) | 5 referral, 2 reseller agencies | Partner installs convert ≥ 2× directory | Partner install → paid ≥ 12% | Channels page, partner statements |
| **5. New Zealand** (wk 12) | Directory + 1 NZ referral partner | AU product transfers with tax changes only | Activation within 10% of AU | Region filter |
| **6. UK** (wk 18) | Directory + direct | A non-GST market needs a localised tool set | Activation ≥ 30% after localisation | Region filter |

**Localisation for each new market** (the code changes the plan would add): NZ GST is 15% with NZBN in place of ABN; the UK has 20% VAT, Companies House numbers, MTD-compatible VAT returns in place of BAS, and GBP prices; the US needs Stripe Tax for sales tax and a per-state nexus review. Data residency (AU-region hosting for the AU launch, UK GDPR for the UK) and the privacy policy follow the market. Entitlements, metering, OAuth and the partner model stay the same. Only the domain tools and the price book change.

## GTM dashboard

![GTM overview: KPIs, funnel, live activity, MRR by plan, installs by market](docs/screenshots/dashboard-overview.png)

| Page | What it answers |
| --- | --- |
| **Funnel & revenue** | Where users drop, MRR/ARR/ARPA, MRR by plan, installs by market with launch markers, live events from this server |
| **Channels & partners** | Conversion by channel, MRR by channel, partner settlement, per-client unit economics |
| **Usage & limits** | Calls per account vs allowance, accounts near the Free cap, Pro accounts in overage, paywall conversion, live tool outcomes |
| **Pricing simulator** | Price, quota, trial, overage, partner share, installs and growth → month-12 MRR, paying accounts, install→paid, ARPA |
| **Install & partner API** | Connector URL, plugin commands, plans, and a button that mints a test partner key |

Charts use a CVD-validated categorical palette (three series at most per chart, so every pair stays distinguishable), with a legend, tooltips and no dual axes. Dark mode has its own validated steps:

![Dark mode](docs/screenshots/dashboard-overview-dark.png)

## Quick start

**Docker (one command):**

```bash
docker compose up --build
```

Open http://localhost:8787 for the dashboard. The MCP endpoint is `http://localhost:8787/mcp`.

**Local (Node 22.13+):**

```bash
make install
make dev
```

Then, in a second terminal, run the scripted MCP client. It signs in through the consent form and walks free tools → paywall → trial → finalised invoice:

```bash
make demo
```

**Try it in a client:**

```bash
claude mcp add --transport http wattle http://localhost:8787/mcp
```

The MCP Inspector CLI also works with a token from `npm run demo -- --token-only`:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --header "Authorization: Bearer <token>" --method tools/list
```

The MCP App can be seen without Claude at http://localhost:8787/dev/app-host/, a reference host page (demo mode only) built on the official `AppBridge`.

**Stripe test mode (optional):** put a `sk_test_…` key in `.env`, run `cd server && npm run stripe:setup` (it creates the products, AUD prices, the inclusive GST tax rate and the Billing Meter, then prints the IDs), and forward webhooks with `docker compose --profile stripe up`. See [`.env.example`](.env.example).

## Tests

`npm test` in `server/` runs 43 tests (Vitest), all in-process, with no network and no keys:

| Suite | Covers |
| --- | --- |
| `e2e.test.ts` | The **official MCP client SDK** doing discovery → DCR → PKCE → token on its own, then the whole funnel: tools and App metadata, the `ui://` resource, free calls, activation, the feature gate, trial, finalising, the quota cap, upgrade link → checkout → signed webhook → Pro, and a token for another audience being rejected |
| `oauth.test.ts` | 401 challenge, RFC 9728/8414 metadata, `iss`, PKCE failure burns the code, plain PKCE and foreign `resource` refused, no open redirect, refresh rotation and reuse revocation, a CIMD client end to end, CIMD SSRF guards, the consent form round-trip |
| `billing.test.ts` | Signature rejection, checkout → active, idempotency, past-due, cancel → churn, demo checkout through the verifier, reseller and referral ledgers (including the 12-month window), meter flush idempotency, seed determinism |
| `entitlements.test.ts` | Feature gates, quota cap, overage, trial window, past-due grace, signed links (tamper and expiry) |
| `domain.test.ts` | ABN checksum (the ATO example ABN), GST maths in cents, tax-invoice compliance rules, BAS netting |
| `simulator.test.ts` | Baseline reproduces itself; price, quota, trial and partner levers move results in the right direction |

CI runs the typecheck and tests, the dashboard build, a manifest check, and a Docker build with a smoke test (health, protected resource metadata, `401` on `/mcp`, GTM API).

**Checked by hand for this release:** the MCP Inspector CLI (`tools/list`, `tools/call`, `resources/read` returning `text/html;profile=mcp-app`), the browser OAuth flow through the consent page, the MCP App in the reference host (render, paywall, trial, finalise, `updateModelContext`), and every dashboard page in light and dark mode.

## Project structure

```
server/
  src/
    mcp/server.ts          9 tools + the ui:// App resource, built per request
    oauth/                 authorization server, CIMD fetcher, token verifier
    billing/               price book, entitlements + metering, Stripe/demo billing, webhook, checkout pages
    partners/              partner accounts, provisioning API, statements, white-label brand
    gtm/                   synthetic seed, metrics, pricing simulator, dashboard API
    domain/                ABN, GST, tax invoice, BAS (pure functions)
  ui/invoice/              the MCP App view (single-file HTML)
  ui/host/                 dev-only reference MCP Apps host
  scripts/                 demo client, Stripe test setup, screenshots
  test/                    Vitest suites
dashboard/                 React + Tailwind + Recharts GTM dashboard
plugin/                    Claude Code plugin: manifest, .mcp.json, skills, icon
.claude-plugin/            marketplace.json (this repo is installable as a marketplace)
docs/                      screenshots, privacy policy, terms
```

## What production would add

An external IdP behind the consent page; Postgres in place of SQLite (the queries are plain SQL); a queue for meter events; Stripe Tax for markets beyond AU; a customer portal link; per-tenant rate limits; and the real ABN Lookup API in place of the synthetic register.

## Author

Built by Senka Ibrahimpašić ([@sibrahimpa1](https://github.com/sibrahimpa1)).

## License

MIT, see [LICENSE](LICENSE).
