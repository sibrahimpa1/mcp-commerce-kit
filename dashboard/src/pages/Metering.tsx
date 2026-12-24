import { useEffect, useState } from "react";
import { PLAN, api, day, int, month as monthName, plural, signedAud, signedInt, useApi, type PlanId } from "../api";
import { Empty, Failed, Loading, useToast, useWidth } from "../components/ui";

interface Finding { key: string; cause: "waiting" | "missing" | "extra" | "amount" | "unexplained"; accountId: string; day: string; ours: number; theirs: number; impactCents: number; fix: "send" | "cancel" | "credit" | null; note: string | null; email: string; business: string | null; plan: PlanId }
interface Res {
  month: string; ours: number; theirs: number; accounts: number; matched: number; findings: Finding[]; waitingCustomer: number; settledWithPartner: number;
  billing: "demo" | "stripe"; months: string[]; unbatched: number; days: { day: string; ours: number; theirs: number }[]; sent?: number; fixed?: string[]; skipped?: string[];
}
const CAUSE: Record<Finding["cause"], string> = { waiting: "Not sent", missing: "Lost after sending", extra: "Metered twice", amount: "Different amount", unexplained: "Totals differ" };
const FIX: Record<string, string> = { send: "Send", cancel: "Cancel event", credit: "Credit customer" };

export default function Metering({ id }: { id?: string }) {
  const m = id && /^\d{4}-\d{2}$/.test(id) ? id : new Date().toISOString().slice(0, 7);
  const { data: d, error, reload, setData } = useApi<Res>(`/api/console/metering?month=${m}`);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [fault, setFault] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => setPicked(new Set()), [m]);
  if (error && !d) return <div className="page"><h1>Metering</h1><Failed error={error} retry={reload} /></div>;
  if (!d) return <div className="page"><h1>Metering</h1><Loading rows={10} /></div>;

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
      <header className="page-head">
        <h1>Metering</h1>
        <select aria-label="Month" value={d.month} onChange={(e) => { location.hash = `metering/${e.target.value}`; }}>{[...new Set([d.month, ...d.months])].map((x) => <option key={x} value={x}>{monthName(x, true)}</option>)}</select>
        <div className="actions">
          {d.billing === "demo" && <select aria-label="Fault for the next send" value={fault} onChange={(e) => setFault(e.target.value)}><option value="">No fault</option><option value="down">Meter down</option><option value="timeout">Answer lost</option><option value="lost">Event lost</option></select>}
          <button className="btn" disabled={busy} onClick={() => run("/api/console/metering/send", { month: d.month, ...(fault && { fault }) }, (r) => (r.sent ? `${plural(r.sent, "call")} sent` : "Nothing was waiting"))}>Send now{d.unbatched ? ` (${int(d.unbatched)})` : ""}</button>
          {fixable.length > 0 && <button className="btn primary" disabled={busy} onClick={() => run("/api/console/metering/fix", { month: d.month, keys: targets.map((f) => f.key) }, (r) => `${int(r.fixed!.length)} fixed${r.skipped!.length ? `, ${int(r.skipped!.length)} already settled` : ""}`)}>Fix {chosen.length || "all"}</button>}
        </div>
      </header>

      <table className="ledger">
        <thead><tr><th>Our ledger</th><th>{other}</th><th>Difference</th><th>At stake, net</th><th>Accounts that match</th></tr></thead>
        <tbody><tr>
          <td className="num" data-label="Our ledger">{int(d.ours)}</td><td className="num" data-label={other}>{int(d.theirs)}</td>
          <td className={`num ${diff ? "bad" : ""}`} data-label="Difference">{signedInt(diff)}</td>
          <td className="num" data-label="At stake, net">{signedAud(impact, 2)}</td>
          <td className="num" data-label="Accounts that match">{int(d.matched)} of {int(d.accounts)}</td>
        </tr></tbody>
      </table>

      {d.days.length > 0 && d.billing === "demo" && <Days days={d.days} />}

      <section>
        <div className="section-head"><h3>Differences</h3></div>
        {d.findings.length === 0 ? <Empty>Both sides agree.</Empty> : (
          <div className="scroll">
            <table className="plain grid-table">
              <thead><tr><th><span className="sr">Select</span></th><th>Account</th><th>Cause</th><th>Day</th><th className="right">Ours</th><th className="right">{other}</th><th className="right">At stake</th><th>Fix</th></tr></thead>
              <tbody>
                {d.findings.map((f) => (
                  <tr key={f.key}>
                    <td>{f.fix && <input type="checkbox" aria-label={`Select ${f.business ?? f.email}`} checked={picked.has(f.key)} onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(f.key); else n.delete(f.key); return n; })} />}</td>
                    <td><a href={`#accounts/${f.accountId}`}>{f.business ?? f.email}</a> <span className="dim">{PLAN[f.plan]}</span></td>
                    <td title={f.note ?? undefined}>{CAUSE[f.cause]}</td><td className="nowrap">{f.day.length === 7 ? monthName(f.day) : day(f.day)}</td>
                    <td className="num right">{int(f.ours)}</td><td className="num right">{int(f.theirs)}</td><td className="num right">{f.impactCents ? signedAud(f.impactCents, 2) : "Within allowance"}</td>
                    <td>{f.fix ? FIX[f.fix] : <span className="dim">Check by hand</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {(d.waitingCustomer > 0 || d.settledWithPartner > 0) && <p className="none">{[d.waitingCustomer > 0 && `${int(d.waitingCustomer)} calls wait for a Stripe customer`, d.settledWithPartner > 0 && `${int(d.settledWithPartner)} calls are settled with partners`].filter(Boolean).join(". ")}.</p>}
    </div>
  );
}

/** Calls per day, with the days that disagree picked out above. */
function Days({ days }: { days: Res["days"] }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const max = Math.max(1, ...days.map((d) => Math.max(d.ours, d.theirs)));
  const step = w / days.length, H = 96, T = 22;
  const off = days.filter((d) => d.ours !== d.theirs);
  return (
    <figure className="days" ref={ref}>
      {w > 0 && (
        <svg width={w} height={H + T + 20} role="img" aria-label={off.length ? `Days that differ: ${off.map((d) => `${day(d.day)} ${signedInt(d.theirs - d.ours)}`).join(", ")}` : "Every day agrees"}>
          {days.map((d, i) => {
            const h = (Math.max(d.ours, d.theirs) / max) * H, bad = d.ours !== d.theirs;
            return (
              <g key={d.day} className={bad ? "off" : ""}>
                <title>{`${day(d.day)}: ours ${int(d.ours)}, meter ${int(d.theirs)}`}</title>
                <rect x={i * step + 1} y={T + H - h} width={Math.max(1, step - 2)} height={h} />
                {bad && step > 0 && <text x={Math.max(16, Math.min(w - 16, (i + 0.5) * step))} y={T + H - h - 6} textAnchor="middle">{signedInt(d.theirs - d.ours)}</text>}
                {(i === 0 || i === days.length - 1 || (i % 7 === 0 && i < days.length - 4)) && <text className="axis" x={i === 0 ? 0 : i === days.length - 1 ? w : (i + 0.5) * step} y={T + H + 15} textAnchor={i === 0 ? "start" : i === days.length - 1 ? "end" : "middle"}>{day(d.day)}</text>}
              </g>
            );
          })}
        </svg>
      )}
    </figure>
  );
}
