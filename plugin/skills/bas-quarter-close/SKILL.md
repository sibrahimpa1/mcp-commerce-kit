---
name: bas-quarter-close
description: Guide an Australian business owner through a quarterly BAS GST estimate with the Wattle estimate_bas tool, from a pasted transaction list or bank export to amounts payable or refundable.
---

# Quarter-end BAS estimate

1. Ask which quarter (Jul–Sep, Oct–Dec, Jan–Mar, Apr–Jun) and get the transactions: pasted, a CSV, or totals.
2. Classify each line as `sale` or `purchase`, then `taxable`, `gst_free`, `export`, `input_taxed` or `capital` (equipment over A$1,000 is usually capital). Ask when you can't tell; don't guess on large amounts.
3. Call `estimate_bas` with GST-inclusive amounts.
4. Report G1, 1A, 1B and the net amount payable or refundable in a short table, then the 2–3 lines that moved the result most.
5. Always close with: "This is an estimate to help you plan. Check it with your registered BAS or tax agent before you lodge."

If the tool returns `upgradeRequired`, follow the `au-small-business` skill's upgrade steps.
