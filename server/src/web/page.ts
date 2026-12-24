/** Minimal server-rendered pages (consent, checkout, success). No framework, no JS required. */
export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function page(title: string, body: string, opts: { brand?: string } = {}) {
  const brand = esc(opts.brand ?? "Wattle");
  return `<!doctype html>
<html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${brand}</title>
<style>
:root{--bg:#eef2ee;--card:#fff;--ink:#14241b;--muted:#55645b;--line:#cfd8d1;--brand:#f0b429;--brand-ink:#14241b;--mark:#12372a;--warn:#9a3412}
@media (prefers-color-scheme:dark){:root{--bg:#0e1712;--card:#16211b;--ink:#e6eee8;--muted:#9fb0a5;--line:#2d3b33;--mark:#e6eee8;--warn:#f0a38a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:440px;margin:6vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:28px}
.logo{font-weight:700;font-size:15px;color:var(--mark);margin-bottom:20px}
.dest{font-size:13px}
h1{font-size:21px;margin:0 0 6px}p{margin:8px 0;color:var(--muted)}
label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
input,select{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:4px;background:var(--bg);color:var(--ink);font:inherit}
button,.btn{display:block;width:100%;margin-top:18px;padding:11px;border:0;border-radius:4px;background:var(--brand);color:var(--brand-ink);font:600 15px/1 inherit;text-align:center;text-decoration:none;cursor:pointer}
.ghost{background:transparent;color:var(--muted);border:1px solid var(--line)}
table{width:100%;border-collapse:collapse;margin:14px 0}td{padding:7px 0;border-bottom:1px solid var(--line)}td:last-child{text-align:right;font-variant-numeric:tabular-nums}
tr.total td{font-weight:700;border-bottom:0}
.opt{font-weight:400;color:var(--muted)}
:focus-visible{outline:3px solid var(--mark);outline-offset:2px}button:disabled{opacity:.55;cursor:default}
.scopes{margin:12px 0;padding:0;list-style:none}.scopes li{padding:6px 0;border-bottom:1px solid var(--line)}
.note{font-size:13px;color:var(--muted);margin-top:16px}.warn{color:var(--warn)}
</style></head><body><div class="wrap"><div class="card"><div class="logo">${brand}</div>${body}</div></div></body></html>`;
}
