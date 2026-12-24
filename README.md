# MCP Commerce Kit

**[Live demo](https://sibrahimpa1.github.io/mcp-commerce-kit/)**

Everything around a paid MCP server: sign-in, plans, metering, billing, partners, and the console to run it.

The product it sells is **Wattle**, a remote MCP server for Australian small businesses (GST, ABN checks, tax invoices, BAS estimates) with an interactive invoice view inside the chat. It starts with one command and needs no Stripe or Claude key.

![An account on its timeline: plan, calls and billing up to now, and what a failed payment will take away in two weeks](docs/screenshots/accounts.png)

All data is synthetic. Stripe runs in test mode only; live keys are refused at startup. GST and BAS results are estimates, not tax advice.

## What it does

**Accounts.** Every account sits on a timeline. Drag the date forward and the page shows what the customer will be able to do, what will be charged and why. A test clock then runs that future for real on one account and puts everything back on reset. Exceptions to the price book (extra calls, a feature on or off, a free plan) have an end date and a reason. Changes can be undone.

**Requests.** Each MCP call is listed live with the decision behind it: token, plan, exceptions, feature, allowance. The same call is decided again on every other plan. Webhook deliveries sit next to it, with attempts, replay, and test events that arrive twice, late or with a wrong signature.

![A refused call, the step that refused it, and the same call on other plans](docs/screenshots/requests.png)

**Spend limits.** An agent can call a tool a thousand times without anyone watching the bill. A customer can cap what extra calls cost in a billing period. The call that would go over the cap is refused, not billed, also when many arrive at once. The assistant may set or lower the cap when asked; raising it takes a person, on a page the assistant links to. The console shows who is stopped, who is close, and the day the cap will be reached.

![An account stopped at its spend limit, with what it spent and when calls start again](docs/screenshots/spend-limit.png)

**Metering.** Our ledger against the meter, day by day. Differences are explained (never sent, lost after sending, metered twice), priced, and fixed without billing anyone twice.

![Metering reconciliation](docs/screenshots/metering.png)

**Pricing.** A new price book is replayed over what customers actually used last month: every bill before and after, revenue at risk, and how price-sensitive customers may be before the change loses money. A second view projects the next 12 months.

![Price change replay](docs/screenshots/pricing.png)

**In the chat.** A gated call is not an error. The tool returns a normal result with an offer, so the model can explain it, start a trial without a card and finish the job in the same conversation. The assistant page shows it in a sample chat, with the customer's plan and usage beside it.

![The invoice view with an upgrade offer](docs/screenshots/mcp-app-paywall.png)

**Partners.** Agencies create client accounts through an API, as resellers at wholesale under their own name or as referrers with a revenue share.

## Run it

```bash
docker compose up --build
```

or, with Node 22.13 or later:

```bash
make install
make dev
```

| | |
| --- | --- |
| Console | http://localhost:8787 |
| MCP endpoint | http://localhost:8787/mcp |
| Assistant: a sample chat with the invoice view | http://localhost:8787/dev/app-host/ |

`make demo` runs a scripted MCP client from sign-in to a finalised invoice; its calls appear in the console. To use a real client:

```bash
claude mcp add --transport http wattle http://localhost:8787/mcp
```

The repo is also a Claude Code plugin marketplace: `/plugin marketplace add sibrahimpa1/mcp-commerce-kit`.

For Stripe test mode, put a `sk_test_…` key and a webhook secret in `.env`, run `npm run stripe:setup` in `server/`, and copy the IDs it prints. [`.env.example`](.env.example) lists every setting.

## How it is built

```mermaid
flowchart LR
    C[MCP client] -->|OAuth 2.1, PKCE| AS[Sign-in]
    C -->|bearer token| MCP["/mcp"]
    MCP --> ENT[Entitlements]
    ENT --> DB[(SQLite)]
    DB --> MET[Metering] --> ST[[Stripe test mode<br/>or demo billing]]
    ST -->|signed webhook| WH[Webhooks] --> DB
    P[Partner API] --> DB
    UI[Console] --> API["/api"] --> DB
```

TypeScript, the MCP TypeScript SDK v2, Express, Node's built-in SQLite, Stripe, React.

- **One decision function.** [`entitlements.ts`](server/src/billing/entitlements.ts) is pure: account, rules and time in, access out. Live calls, the inspector's comparison and the timeline all use it, so they can't disagree.
- **One lifecycle.** [`lifecycle.ts`](server/src/billing/lifecycle.ts) is a state machine for trials, renewals, proration, retries and grace. It drives demo billing, the test clock and the forecast.
- **Decide and count together.** The allowance check, the spend limit and the usage row are one transaction, so two calls at once can't both take the last free one or the last cent.
- **At-least-once metering, billed once.** Usage is closed into batches with a fixed ID before it is sent. A batch whose outcome is unknown for longer than Stripe de-duplicates is held for reconciliation instead of being resent.
- **Webhooks in any order.** Events are verified, applied once, and dropped when older than the last change. A failed one answers 500 and can be replayed.
- **Tokens.** Bound to this server, stored hashed, rotated on refresh. Reusing an old refresh token ends that session. Client metadata documents are fetched with private addresses blocked and DNS pinned.
- **Console.** Changes carry the version the operator was looking at and are refused if the account moved on. Tool arguments are logged as types and lengths, for 14 days.

**The live demo** is this server and console without the server: the same TypeScript runs in a web worker, on SQLite in WebAssembly, and keeps its data in your browser. [`demo/`](demo) holds only what Node, Express and Stripe's signature helpers provided. After `make install`, `make live-demo` builds it into `demo/dist` and tests it.

## Tests

```bash
make test
```

The end-to-end suite drives the server with the official MCP client SDK. No network or keys needed. The demo's contract tests send the same requests to the server on Node and to the demo and compare every answer.

## Limits

- Sign-in accepts any email. A public deployment needs an identity provider in its place, and the server refuses to start on a public address without an explicit override.
- The link to raise a spend limit keeps the assistant from doing it through its tools. An agent that can also browse the web and submit forms could still open the link; a public deployment should ask for sign-in there.
- A spend limit covers calls metered here. In Stripe mode the invoice is made by Stripe from the same usage, and its rounding is Stripe's. Clients of a reseller have no limit of their own.
- The console has one operator key, not user accounts with roles.
- With a Stripe key, subscriptions are changed in Stripe; plan changes, cancellation and the test clock in the console work in demo billing only. Stripe reports meter totals per customer, so a difference there is shown but not traced to a single event.
- Reconciliation prices differences by calendar month, while invoices follow each customer's billing period.
- Price sensitivity and the 12-month projection rest on assumptions, not measurements.
- One process and one SQLite file. ABN lookups use a synthetic register.

[Privacy](docs/privacy.md) · [Terms](docs/terms.md) · [MIT license](LICENSE)

Built by Senka Ibrahimpašić ([@sibrahimpa1](https://github.com/sibrahimpa1)).
