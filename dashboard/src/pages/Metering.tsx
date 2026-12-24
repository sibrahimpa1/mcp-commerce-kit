import { useEffect, useState } from "react";
import { PLAN, api, day, int, month as monthName, plural, signedAud, signedInt, useApi, type PlanId } from "../api";
import { Card, Empty, Failed, Head, Icon, Loading, Pill, useToast, useWidth, type Tone } from "../components/ui";

interface Finding { key: string; cause: "waiting" | "missing" | "extra" | "amount" | "unexplained"; accountId: string; day: string; ours: number; theirs: number; impactCents: number; fix: "send" | "cancel" | "credit" | null; note: string | null; email: string; business: string | null; plan: PlanId }
interface Res {
  month: string; ours: number; theirs: number; accounts: number; matched: number; findings: Finding[]; waitingCustomer: number; settledWithPartner: number;
  billing: "demo" | "stripe-test"; months: string[]; unbatched: number; days: { day: string; ours: number; theirs: number }[]; sent?: number; fixed?: string[]; skipped?: string[];
}
const CAUSE: Record<Finding["cause"], string> = { waiting: "Not sent", missing: "Lost after sending", extra: "Metered twice", amount: "Different amount", unexplained: "Totals differ" };
const CAUSE_TONE: Record<Finding["cause"], Tone> = { waiting: "accent", missing: "bad", extra: "warn", amount: "warn", unexplained: "bad" };
const FIX: Record<string, string> = { send: "Send", cancel: "Cancel event", credit: "Credit customer" };

export default function Metering({ id }: { id?: string }) {
  const m = id && /^\d{4}-\d{2}$/.test(id) ? id : new Date().toISOString().slice(0, 7);
  const { data: d, error, reload, setData } = useApi<Res>(`/api/console/metering?month=${m}`);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [fault, setFault] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => setPicked(new Set()), [m]);
  if (error && !d) return <div className="page"><Head title="Metering" /><div className="card"><Failed error={error} retry={reload} /></div></div>;
  if (!d) return <div className="page"><Head title="Metering" /><div className="card"><Loading rows={12} /></div></div>;

  const run = async (path: string, body: object, say: (r: Res) => string) => {
    setBusy(true);
    try { const r = await api<Res>(path, body); setData(r); setPicked(new Set()); toast({ text: say(r) }); }
    catch (e) { toast({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  const fixable = d.findings.filter((f) => f.fix);
  const chosen = fixable.filter((f) => picked.has(f.key));
  const targets = chosen.length ? chosen : fixable;
  const impact = d.findings.reduce((s, f) => s + f.impactCents, 0);
  const diff = d.theirs - d.ours;
  const other = d.billing === "demo" ? "Meter" : "Stripe";

  return (
    <div className="page">
      <Head title="Metering" sub={`Our count against the ${other === "Meter" ? "meter" : "Stripe meter"}`}>
        <div className="actions">
          <select aria-label="Month" value={d.month} onChange={(e) => { location.hash = `metering/${e.target.value}`; }}>{[...new Set([d.month, ...d.months])].map((x) => <option key={x} value={x}>{monthName(x, true)}</option>)}</select>
          {d.billing === "demo" && <select aria-label="Fault for the next send" value={fault} onChange={(e) => setFault(e.target.value)}><option value="">No fault</option><option value="down">Meter down</option><option value="timeout">Answer lost</option><option value="lost">Event lost</option></select>}
          <button className="btn" disabled={busy} onClick={() => run("/api/console/metering/send", { month: d.month, ...(fault && { fault }) }, (r) => (r.sent ? `${plural(r.sent, "call")} sent` : "Nothing was waiting"))}>Send now{d.unbatched ? ` (${int(d.unbatched)})` : ""}</button>
        </div>
      </Head>

      <div className="grid balance">
        <section className="card">
          <dl className="stats">
            <div><dt><i className="dot" />Our ledger</dt><dd>{int(d.ours)}</dd></div>
            <div><dt><i className="dot" style={{ background: "var(--c2)" }} />{other}</dt><dd>{int(d.theirs)}</dd></div>
            <div><dt>Difference</dt><dd><Pill tone={diff ? "bad" : "good"}>{signedInt(diff)}</Pill></dd></div>
          </dl>
          {d.days.length > 0 && d.billing === "demo" ? <Days days={d.days} /> : <div className="empty" />}
        </section>
        <section className="card hero stake">
          <Pill icon="scale">{d.findings.length ? plural(d.findings.length, "difference") : "In balance"}</Pill>
          <p className="big num">{signedAud(impact, 2)}</p>
          <p className="muted">At stake, net</p>
          {d.findings.length > 0 && <ul className="causes">{Object.entries(CAUSE).map(([k, t]) => [t, d.findings.filter((f) => f.cause === k).length] as const).filter(([, n]) => n).map(([t, n]) => <li key={t}>{t}<b className="num">{n}</b></li>)}</ul>}
          <div className="match"><div><span>Accounts that match</span><b className="num">{int(d.matched)} of {int(d.accounts)}</b></div><div className="bar"><i style={{ width: `${d.accounts ? (d.matched / d.accounts) * 100 : 100}%` }} /></div></div>
          {fixable.length > 0 && <div className="actions"><button className="btn" disabled={busy} onClick={() => run("/api/console/metering/fix", { month: d.month, keys: targets.map((f) => f.key) }, (r) => `${int(r.fixed!.length)} fixed${r.skipped!.length ? `, ${int(r.skipped!.length)} already settled` : ""}`)}><Icon name="check" />Fix {chosen.length || "all"}</button></div>}
        </section>
      </div>

      <Card title="Differences" icon="scale" flush end={d.findings.length > 0 && <span className="muted">{chosen.length ? `${chosen.length} selected` : ""}</span>}>
        {d.findings.length === 0 ? <Empty icon="check">Both sides agree.</Empty> : (
          <div className="scroll">
            <table className="stack">
              <thead><tr><th><span className="sr">Select</span></th><th>Account</th><th>Cause</th><th>Day</th><th className="right">Ours</th><th className="right">{other}</th><th className="right">At stake</th><th>Fix</th></tr></thead>
              <tbody>
                {d.findings.map((f) => (
                  <tr key={f.key}>
                    <td>{f.fix && <input type="checkbox" aria-label={`Select ${f.business ?? f.email}`} checked={picked.has(f.key)} onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(f.key); else n.delete(f.key); return n; })} />}</td>
                    <td><a href={`#accounts/${f.accountId}`}>{f.business ?? f.email}</a><span className="sub">{PLAN[f.plan]}</span></td>
                    <td title={f.note ?? undefined}><Pill tone={CAUSE_TONE[f.cause]}>{CAUSE[f.cause]}</Pill></td><td className="nowrap" data-label="Day">{f.day.length === 7 ? monthName(f.day) : day(f.day)}</td>
                    <td className="num right" data-label="Ours">{int(f.ours)}</td><td className="num right" data-label={other}>{int(f.theirs)}</td><td className="num right" data-label="At stake">{f.impactCents ? signedAud(f.impactCents, 2) : "Within allowance"}</td>
                    <td data-label="Fix">{f.fix ? FIX[f.fix] : <span className="muted">Check by hand</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {(d.waitingCustomer > 0 || d.settledWithPartner > 0) && <p className="muted small">{[d.waitingCustomer > 0 && `${int(d.waitingCustomer)} calls wait for a Stripe customer`, d.settledWithPartner > 0 && `${int(d.settledWithPartner)} calls are settled with partners`].filter(Boolean).join(". ")}.</p>}
    </div>
  );
}

/** Calls per day: our count and the meter's side by side, with the days that disagree marked. */
function Days({ days }: { days: Res["days"] }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...days.map((d) => Math.max(d.ours, d.theirs)));
  const step = w / days.length, H = 170, T = 34, bar = Math.min(16, step * 0.36);
  const off = days.filter((d) => d.ours !== d.theirs);
  const at = hover === null ? null : days[hover];
  const h = (n: number) => Math.max(2, (n / max) * H);
  return (
    <figure className="chart days" ref={ref}>
      {w > 0 && (
        <svg width={w} height={H + T + 26} role="img" aria-label={off.length ? `Days that differ: ${off.map((d) => `${day(d.day)} ${signedInt(d.theirs - d.ours)}`).join(", ")}` : "Every day agrees"}
          onPointerLeave={() => setHover(null)} onPointerMove={(e) => setHover(Math.max(0, Math.min(days.length - 1, Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left) / step))))}>
          {[0, 0.5, 1].map((t) => <line key={t} className="grid-line" x1={0} x2={w} y1={T + H * t} y2={T + H * t} />)}
          {days.map((d, i) => {
            const bad = d.ours !== d.theirs, mid = (i + 0.5) * step, top = T + H - h(Math.max(d.ours, d.theirs)), text = signedInt(d.theirs - d.ours), tw = text.length * 7 + 14;
            return (
              <g key={d.day} className={bad ? "off" : ""}>
                {(bad || hover === i) && <rect className="hover" x={mid - step / 2 + 1} y={T - 28} width={Math.max(1, step - 2)} height={H + 28} rx={Math.min(10, step / 3)} />}
                <rect className="ours" x={mid - bar - 1} y={T + H - h(d.ours)} width={bar} height={h(d.ours)} rx={Math.min(4, bar / 2)} /><rect className="theirs" x={mid + 1} y={T + H - h(d.theirs)} width={bar} height={h(d.theirs)} rx={Math.min(4, bar / 2)} />
                {bad && <g className="flag"><rect x={Math.max(0, Math.min(w - tw, mid - tw / 2))} y={Math.max(0, top - 26)} width={tw} height={20} rx={10} /><text x={Math.max(tw / 2, Math.min(w - tw / 2, mid))} y={Math.max(0, top - 26) + 14} textAnchor="middle">{text}</text></g>}
                {(i === 0 || i === days.length - 1 || (i % 7 === 0 && i < days.length - 4)) && <text x={i === 0 ? 0 : i === days.length - 1 ? w : mid} y={T + H + 20} textAnchor={i === 0 ? "start" : i === days.length - 1 ? "end" : "middle"}>{day(d.day)}</text>}
              </g>
            );
          })}
        </svg>
      )}
      {at && <div className="tip" style={{ left: Math.max(0, Math.min(w - 180, (hover! + 0.5) * step + (hover! > days.length / 2 ? -190 : 12))) }}><b>{day(at.day)}</b><div><i className="dot" />Ours<span>{int(at.ours)}</span></div><div><i className="dot" style={{ background: "var(--c2)" }} />Meter<span>{int(at.theirs)}</span></div></div>}
    </figure>
  );
}
