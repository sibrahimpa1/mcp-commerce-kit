# Wattle Business Tools (Claude plugin)

GST maths, ABN checks, ATO-compliant tax invoices with an interactive invoice builder, and BAS estimates for Australian small businesses, inside Claude.

## What you get

- **MCP connector** `wattle`: a remote MCP server over Streamable HTTP. You sign in with OAuth the first time you use a tool.
- **Skill `au-small-business`**: tells Claude which tool fits, the GST rules to apply, and how to handle a plan limit politely.
- **Skill `bas-quarter-close`**: a guided quarter-end BAS estimate.

## Install

```
/plugin marketplace add sibrahimpa1/mcp-commerce-kit
/plugin install wattle-business-tools@wattle-tools
```

The `server_url` option defaults to a local server (`http://localhost:8787`). Point it at a hosted or partner white-label server instead.

## Plans

Free: 50 tool calls a month, GST, ABN checks and draft invoices. Pro (A$29/month incl. GST) and Business (A$79) add finalised invoices, BAS estimates and bulk ABN checks. A 14-day Pro trial needs no card.

[Privacy](../docs/privacy.md) · [Terms](../docs/terms.md) · [Source and docs](https://github.com/sibrahimpa1/mcp-commerce-kit)
