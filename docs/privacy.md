# Privacy policy (reference implementation)

Wattle is a portfolio reference implementation. The demo runs on synthetic data, and a self-hosted instance stores data only in its own SQLite database. This page shows the privacy policy a production launch would publish, and it is what the plugin's `privacyPolicyUrl` points to.

**What the server stores**

- Account: email address, optional business name, region, plan, billing status.
- OAuth: hashed access and refresh tokens, hashed authorization codes, registered client metadata.
- Usage: one row per tool call (tool name, outcome, timestamp) for metering and quota.
- Request log: time, account, client, tool, outcome, duration and the plan decision. Tool arguments are reduced to their types and lengths before they are written; only option fields such as `mode` or `dueInDays` and the invoice ID keep their value.
- Webhook deliveries: the Stripe event payloads received for an account, and what was done with them.
- Invoices you create: the invoice content you send to `create_invoice`.
- Billing: Stripe customer and subscription IDs. Card details go to Stripe and never reach this server.

**What it does not store:** conversation content, prompts, or anything outside tool arguments.

**Processors:** Stripe (payments). In production, an identity provider for sign-in.

**Retention and deletion:** account data is kept while the account is open. The request log is deleted after 14 days. Usage rows are folded into daily totals after 90 days. Deletion on request is an operator task; this reference implementation has no self-service deletion. Australian Privacy Principles apply to a production launch in Australia; GDPR applies to the UK expansion.
