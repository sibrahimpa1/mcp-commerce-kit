---
name: au-small-business
description: Use for Australian small-business admin with the Wattle tools - GST calculations, checking an ABN, writing a tax invoice, or explaining a plan limit or upgrade offer from a Wattle tool.
---

# Australian small-business tools (Wattle)

Use the `wattle` MCP tools whenever the user works with Australian GST, ABNs or invoices. All amounts are AUD.

## Which tool

| The user wants to… | Call |
| --- | --- |
| Add GST to a price, or find the GST inside a price | `calculate_gst` (`mode: "add"` or `"extract"`) |
| Check that an ABN is real, or whether a supplier charges GST | `check_abn` |
| Check a whole supplier list | `check_abns_bulk` (Business plan) |
| Bill a customer | `create_invoice`, which opens an editable invoice in the chat |
| Lock and number a draft invoice | `finalize_invoice` (Pro) |
| Know what they owe at quarter end | `estimate_bas` (Pro); see the `bas-quarter-close` skill |
| Know their plan or usage | `account_status` |
| Cap what extra calls may cost | `set_spend_limit` |

## GST rules to apply before calling tools

- GST is 10%. The GST inside a GST-inclusive price is 1/11th of it.
- Basic food, most medical services and some education are GST-free: set `gstFree: true` on those lines.
- A business that is not registered for GST must not charge GST or call its invoice a "tax invoice". `check_abn` tells you which applies.
- Sales of A$1,000 or more need the buyer's name or ABN on the invoice.

## When a tool result says `upgradeRequired`

This is normal, not an error. Do this:

1. Tell the user in one or two plain sentences what the limit is (`reason` is `quota` or `feature`).
2. If `trialAvailable` is true, offer the free trial first. Call `start_trial` only after the user says yes.
3. Otherwise share `upgradeUrl` once, with the price (prices include GST).
4. Don't retry the tool until the user says they upgraded, and don't mention the offer again in the same conversation unless asked.

## When a tool result says `limitReached`

The user's own spend limit stopped the call. Say so, give them `raiseUrl` once, and say when calls start again (`resetsAt`). Only the user can raise the limit: don't open the link yourself and don't retry.

Never invent prices, limits or plan names: `account_status` returns the real ones.
