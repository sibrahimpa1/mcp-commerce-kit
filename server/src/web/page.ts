/** Minimal server-rendered pages (consent, checkout, success). No framework, no JS required. */
export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function page(title: string, body: string, opts: { brand?: string } = {}) {
  const brand = esc(opts.brand ?? "Wattle");
  return `<!doctype html>
<html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${brand}</title>
<style>
:root{--bg:#f6f7f4;--card:#fff;--ink:#1d2a22;--muted:#5d6b62;--line:#e3e7e0;--brand:#2f6b3f;--brand-ink:#fff;--accent:#e2a72e;--warn:#9a3412}
@media (prefers-color-scheme:dark){:root{--bg:#121714;--card:#1a211c;--ink:#e8efe9;--muted:#9aa89f;--line:#2a332d;--brand:#5fae73;--brand-ink:#0c1a10}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:440px;margin:6vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}
.logo{display:flex;align-items:center;gap:10px;font-weight:700;font-size:17px;margin-bottom:18px}
.dot{width:26px;height:26px;border-radius:50%;background:radial-gradient(circle at 35% 35%,#f7d36b,var(--accent))}
h1{font-size:21px;margin:0 0 6px}p{margin:8px 0;color:var(--muted)}
label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
input,select{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit}
button,.btn{display:block;width:100%;margin-top:18px;padding:11px;border:0;border-radius:8px;background:var(--brand);color:var(--brand-ink);font:600 15px/1 inherit;text-align:center;text-decoration:none;cursor:pointer}
.ghost{background:transparent;color:var(--muted);border:1px solid var(--line)}
table{width:100%;border-collapse:collapse;margin:14px 0}td{padding:7px 0;border-bottom:1px solid var(--line)}td:last-child{text-align:right;font-variant-numeric:tabular-nums}
tr.total td{font-weight:700;border-bottom:0}
.pill{display:inline-block;font-size:12px;padding:2px 8px;border-radius:99px;background:var(--bg);border:1px solid var(--line);color:var(--muted)}
.scopes{margin:12px 0;padding:0;list-style:none}.scopes li{padding:6px 0;border-bottom:1px solid var(--line)}
.note{font-size:12px;color:var(--muted);margin-top:16px}.warn{color:var(--warn)}
</style></head><body><div class="wrap"><div class="card"><div class="logo"><span class="dot"></span>${brand}</div>${body}</div></div></body></html>`;
}
