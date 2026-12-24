/** Minimal server-rendered pages (consent, checkout, success). No framework, no JS required. */
export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function page(title: string, body: string, opts: { brand?: string } = {}) {
  const brand = esc(opts.brand ?? "Wattle");
  // A partner's white label shows the name alone.
  const mark = opts.brand && opts.brand !== "Wattle" ? "" : `<img src="/favicon.svg" alt="">`;
  return `<!doctype html>
<html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${brand}</title>
<style>
:root{--bg:#f3f6fc;--glow:rgb(96 165 250/.24);--card:#fff;--ink:#0f1629;--muted:#56607a;--line:rgb(15 30 80/.1);--edge:rgb(15 30 80/.22);--field:#fff;--well:#f5f8fe;--good:#047857;--warn:#be123c;--mark:#2f6ae6}
@media (prefers-color-scheme:dark){:root{--bg:#0a0f1c;--glow:rgb(47 106 230/.26);--card:#121a2c;--ink:#e9eefa;--muted:#9daac6;--line:rgb(160 190 255/.12);--edge:rgb(160 190 255/.26);--field:#0f1626;--well:#182238;--good:#4ade80;--warn:#fb7d92;--mark:#9cc3ff}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(900px 480px at 50% -10%,var(--glow),transparent 65%),var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:460px;margin:0 auto;padding:8vh 16px 32px}
.card{background:var(--card);border:1px solid var(--line);border-radius:24px;padding:28px;box-shadow:0 24px 60px -30px rgb(20 30 70/.35)}
.logo{display:flex;align-items:center;gap:12px;font-weight:600;font-size:17px;margin-bottom:22px}.logo img{width:40px;height:40px;border-radius:13px}
h1{font-size:24px;line-height:1.25;letter-spacing:-.02em;font-weight:600;margin:0 0 6px}p{margin:8px 0;color:var(--muted)}p b{color:var(--ink);font-weight:600}.dest{font-size:13px;overflow-wrap:anywhere}
label{display:block;font-size:13px;font-weight:500;margin:16px 0 6px}
input,select{width:100%;min-height:44px;padding:0 14px;border:1px solid var(--edge);border-radius:12px;background:var(--field);color:var(--ink);font:inherit;font-size:16px}input[aria-invalid]{border-color:var(--warn)}
button,.btn{display:block;width:100%;min-height:46px;margin-top:20px;border:0;border-radius:13px;background:linear-gradient(135deg,#1e40af,#2f6ae6);box-shadow:0 12px 24px -14px #1e40af;color:#fff;font:inherit;font-weight:600;text-align:center;text-decoration:none;cursor:pointer}button:hover{filter:brightness(1.07)}button.quiet{margin-top:10px;background:none;box-shadow:inset 0 0 0 1px var(--edge);color:var(--ink)}
table{width:100%;border-collapse:separate;border-spacing:0;margin:18px 0;padding:6px 16px;background:var(--well);border:1px solid var(--line);border-radius:16px}td{padding:10px 0;border-bottom:1px solid var(--line)}td:last-child{text-align:right;font-variant-numeric:tabular-nums}
tr.total td{font-weight:600;font-size:17px;border-bottom:0}
.opt{font-weight:400;color:var(--muted)}
:focus-visible{outline:2px solid var(--mark);outline-offset:2px}button:disabled{opacity:.55;cursor:default}
.scopes{margin:16px 0;padding:4px 16px;list-style:none;background:var(--well);border:1px solid var(--line);border-radius:16px}.scopes li{position:relative;padding:10px 0 10px 26px;border-bottom:1px solid var(--line)}.scopes li:last-child{border:0}.scopes li::before{content:"";position:absolute;left:4px;top:14px;width:6px;height:11px;border:solid var(--good);border-width:0 2px 2px 0;transform:rotate(42deg)}
.note{font-size:13px;margin-top:16px}.warn{color:var(--warn)}
</style></head><body><div class="wrap"><div class="card"><div class="logo">${mark}${brand}</div>${body}</div></div></body></html>`;
}
