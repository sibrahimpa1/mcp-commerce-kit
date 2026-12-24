/** Minimal server-rendered pages (consent, checkout, success). No framework, no JS required. */
export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function page(title: string, body: string, opts: { brand?: string } = {}) {
  const brand = esc(opts.brand ?? "Wattle");
  return `<!doctype html>
<html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${brand}</title>
<style>
:root{--bg:#dce8f7;--card:#fff;--ink:#101b3d;--muted:#4b5a80;--line:#c9d7ec;--field:#fff;--edge:#7389b8;--band:#1c40c8;--brand:#1c40c8;--brand-ink:#fff;--mark:#1c40c8;--warn:#b3202a}
@media (prefers-color-scheme:dark){:root{--bg:#0c1430;--card:#131d40;--ink:#e7edfb;--muted:#a5b2d4;--line:#2b3966;--field:#0c1430;--edge:#6b7db0;--band:#2145c9;--brand:#9dbbff;--brand-ink:#0c1430;--mark:#9dbbff;--warn:#ff9d9d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:440px;margin:6vh auto;padding:0 16px}
.card{background:var(--card);border-radius:6px;padding:0 28px 28px;overflow:hidden}
.logo{font-weight:600;font-size:16px;background:var(--band);color:#fff;margin:0 -28px 24px;padding:12px 28px}
.dest{font-size:13px}
h1{font-size:21px;margin:0 0 6px}p{margin:8px 0;color:var(--muted)}
label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
input,select{width:100%;padding:10px 12px;border:1px solid var(--edge);border-radius:3px;background:var(--field);color:var(--ink);font:inherit}
button,.btn{display:block;width:100%;margin-top:18px;padding:11px;border:0;border-radius:3px;background:var(--brand);color:var(--brand-ink);font:600 15px/1 inherit;text-align:center;text-decoration:none;cursor:pointer}
.ghost{background:transparent;color:var(--muted);border:1px solid var(--line)}
table{width:100%;border-collapse:collapse;margin:14px 0}td{padding:7px 0;border-bottom:1px solid var(--line)}td:last-child{text-align:right;font-variant-numeric:tabular-nums}
tr.total td{font-weight:700;border-bottom:0}
.opt{font-weight:400;color:var(--muted)}
:focus-visible{outline:3px solid var(--mark);outline-offset:2px}button:disabled{opacity:.55;cursor:default}
.scopes{margin:12px 0;padding:0;list-style:none}.scopes li{padding:6px 0;border-bottom:1px solid var(--line)}
.note{font-size:13px;color:var(--muted);margin-top:16px}.warn{color:var(--warn)}
</style></head><body><div class="wrap"><div class="card"><div class="logo">${brand}</div>${body}</div></div></body></html>`;
}
