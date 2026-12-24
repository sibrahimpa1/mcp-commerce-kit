import { useEffect, useMemo, useState } from "react";
import { PLAN, api, aud, int, month as monthName, pct, plural, signedAud, useApi, type PlanId } from "../api";
import { Chart, Failed, Loading, Segmented, useToast } from "../components/ui";

interface Book { proPrice: number; businessPrice: number; proIncluded: number; businessIncluded: number; proOverage: number; businessOverage: number; freeQuota: number }
interface Input extends Book { elasticity: number; policy: "all" | "cap" | "keep"; capPct: number }
interface Row { id: string; email: string; business: string | null; plan: PlanId; calls: number; nowCents: number; newCents: number; changePct: number; stay: number; atRiskCents: number; cheaperOn: PlanId | null }
interface Replay {
  month: string; total: number; rows: Row[]; free: { accounts: number; nowAtCap: number; newAtCap: number };
  summary: { accounts: number; up: number; down: number; same: number; todayCents: number; ifAllStayCents: number; expectedCents: number; changeCents: number; atRiskCents: number; leaving: number; breakEven: number | null; bins: { from: number | null; to: number | null; n: number }[] };
  byMonth: { month: string; accounts: number; changeCents: number; atRiskCents: number }[];
}

export default function Pricing({ id }: { id?: string }) {
  const tab = id === "projection" ? "projection" : "replay";
  return (
    <div className="page">
      <header className="page-head"><h1>Pricing</h1>
        <Segmented label="View" value={tab} options={[["replay", "Existing customers"], ["projection", "Next 12 months"]]} onChange={(v) => { location.hash = v === "replay" ? "pricing" : "pricing/projection"; }} />
      </header>
      {tab === "replay" ? <ReplayView /> : <Projection />}
    </div>
  );
}

const ROWS: { label: string; pro: keyof Book; business: keyof Book; unit: string; step: number; min: number; max: number }[] = [
  { label: "Price, A$ a month", pro: "proPrice", business: "businessPrice", unit: "A$", step: 1, min: 1, max: 1000 },
  { label: "Calls included", pro: "proIncluded", business: "businessIncluded", unit: "", step: 100, min: 0, max: 100_000 },
  { label: "Extra call, cents", pro: "proOverage", business: "businessOverage", unit: "c", step: 0.1, min: 0, max: 100 },
];

function NumberInput({ value, was, onChange, ...p }: { value: number; was: number; onChange: (n: number) => void; min: number; max: number; step: number; "aria-label": string }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { if (Number(text) !== value) setText(String(value)); }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const n = Number(text), ok = text !== "" && Number.isFinite(n) && n >= p.min && n <= p.max;
  return <input type="number" {...p} value={text} className={`num ${value !== was ? "edited" : ""}`} aria-invalid={!ok} onChange={(e) => { setText(e.target.value); const v = Number(e.target.value); if (e.target.value !== "" && v >= p.min && v <= p.max) onChange(p["aria-label"].includes("Calls") || p["aria-label"].includes("Free") ? Math.round(v) : v); }} onBlur={() => { if (!ok) setText(String(value)); }} />;
}

function ReplayView() {
  const { data: book, error } = useApi<Book>("/api/gtm/price-book");
  const [input, setInput] = useState<Input>();
  const [r, setR] = useState<Replay>();
  const [fail, setFail] = useState("");
  const toast = useToast();
  // Start from a change worth looking at, not from an empty comparison.
  useEffect(() => { if (book && !input) setInput({ ...book, proPrice: book.proPrice + 6, elasticity: 0.8, policy: "all", capPct: 10 }); }, [book, input]);
  useEffect(() => {
    if (!input) return;
    let on = true;
    const t = setTimeout(() => api<Replay>("/api/gtm/replay", input).then((x) => { if (on) { setR(x); setFail(""); } }, (e: Error) => { if (on) setFail(e.message); }), 150);
    return () => { on = false; clearTimeout(t); };
  }, [input]);
  if (error) return <Failed error={error} />;
  if (fail && !r) return <div className="empty"><p>{fail}</p></div>;
  if (!book || !input || !r) return <Loading rows={10} />;
  const s = r.summary;
  const set = (patch: Partial<Input>) => setInput({ ...input, ...patch });
  const changed = Object.keys(book).some((k) => book[k as keyof Book] !== input[k as keyof Book]);
  const csv = async () => {
    try {
      const res = await fetch("/api/gtm/replay?format=csv", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
      if (!res.ok) throw new Error("The export failed.");
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement("a"), { href: url, download: `price-change-${r.month}.csv` });
      a.click(); URL.revokeObjectURL(url);
    } catch (e) { toast({ text: (e as Error).message, bad: true }); }
  };
  const bin = (b: { from: number | null; to: number | null }) => {
    const p = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(Math.round(x * 100))}%`;
    if (b.from === -0.001) return "Same";
    if (b.from === null) return `Under ${p(b.to!)}`;
    if (b.to === null) return `Over ${p(b.from)}`;
    return `${p(b.from === 0.001 ? 0 : b.from)} to ${p(b.to === -0.001 ? 0 : b.to)}`;
  };
  const most = Math.max(1, ...s.bins.map((b) => b.n));

  return (
    <div className="pricing">
      <form className="levers" onSubmit={(e) => e.preventDefault()} aria-label="New prices">
        <table className="plain"><thead><tr><th><span className="sr">Setting</span></th><th>Pro</th><th>Business</th></tr></thead><tbody>
          {ROWS.map((x) => <tr key={x.label}><th scope="row">{x.label}</th>{(["pro", "business"] as const).map((p) => <td key={p}><NumberInput aria-label={`${PLAN[p]} ${x.label}`} min={x.min} max={x.max} step={x.step} value={input[x[p]]} was={book[x[p]]} onChange={(n) => set({ [x[p]]: n })} /></td>)}</tr>)}
          <tr><th scope="row">Free calls</th><td colSpan={2}><NumberInput aria-label="Free calls" min={1} max={10_000} step={10} value={input.freeQuota} was={book.freeQuota} onChange={(n) => set({ freeQuota: n })} /></td></tr>
        </tbody></table>
        <label className="field"><span>Existing customers</span><select value={input.policy} onChange={(e) => set({ policy: e.target.value as Input["policy"] })}><option value="all">Move to the new prices</option><option value="cap">Move, with a cap on increases</option><option value="keep">Keep the old prices</option></select></label>
        {input.policy === "cap" && <label className="field"><span>Largest increase, %</span><NumberInput aria-label="Largest increase in percent" min={0} max={200} step={1} value={input.capPct} was={10} onChange={(n) => set({ capPct: n })} /></label>}
        <label className="field"><span>Price sensitivity <b className="num">{input.elasticity.toFixed(1)}</b></span>
          <input type="range" min={0} max={3} step={0.1} value={input.elasticity} onChange={(e) => set({ elasticity: Number(e.target.value) })} aria-valuetext={`${input.elasticity}, a 10% increase loses ${pct(1 - 1.1 ** -input.elasticity, 1)}`} />
          <small>A 10% increase loses {pct(1 - 1.1 ** -input.elasticity, 1)} of customers{s.breakEven !== null && <>. The change pays off while this is under {s.breakEven.toFixed(2)}</>}</small></label>
        {changed && <button type="button" className="btn" onClick={() => set(book)}>Today's prices</button>}
      </form>

      <div className="result">
        <p className="answer"><b className={s.changeCents < 0 ? "bad" : ""}>{signedAud(s.changeCents)}</b> a month expected, on {aud(s.todayCents, 0)} today</p>
        <dl className="facts">
          <div><dt>If everyone stays</dt><dd className="num">{signedAud(s.ifAllStayCents - s.todayCents)}</dd></div>
          <div><dt>Revenue at risk</dt><dd className="num">{aud(s.atRiskCents, 0)}</dd></div>
          <div><dt>Bills up</dt><dd className="num">{int(s.up)}</dd></div>
          <div><dt>Bills down</dt><dd className="num">{int(s.down)}</dd></div>
          <div><dt>Free users at the limit</dt><dd className="num">{int(r.free.nowAtCap)} → {int(r.free.newAtCap)}</dd></div>
        </dl>
        <div className="cols">
          <section><div className="section-head"><h3>Change in bill</h3></div>
            <table className="plain bins"><tbody>{s.bins.map((b) => <tr key={bin(b)}><th scope="row">{bin(b)}</th><td className="bar"><i style={{ width: `${(b.n / most) * 100}%` }} className={b.from !== null && b.from >= 0.001 ? "up" : b.to !== null && b.to <= -0.001 ? "down" : ""} /></td><td className="num right">{int(b.n)}</td></tr>)}</tbody></table>
          </section>
          <section><div className="section-head"><h3>Same change, earlier months</h3></div>
            <table className="plain"><thead><tr><th>Month</th><th className="right">Accounts</th><th className="right">Expected</th><th className="right">At risk</th></tr></thead><tbody>{r.byMonth.map((m) => <tr key={m.month}><th scope="row">{monthName(m.month, true)}</th><td className="num right">{int(m.accounts)}</td><td className={`num right ${m.changeCents < 0 ? "bad" : ""}`}>{signedAud(m.changeCents)}</td><td className="num right">{aud(m.atRiskCents, 0)}</td></tr>)}</tbody></table>
          </section>
        </div>
        <section>
          <div className="section-head"><h3>Accounts</h3><button className="btn" onClick={csv}>Export CSV</button></div>
          <div className="scroll"><table className="plain grid-table"><thead><tr><th>Account</th><th>Plan</th><th className="right">Calls</th><th className="right">Bill now</th><th className="right">New bill</th><th className="right">Change</th><th className="right">At risk</th><th>Cheaper on</th></tr></thead><tbody>
            {r.rows.slice(0, 40).map((x) => <tr key={x.id}><td><a href={`#accounts/${x.id}`}>{x.business ?? x.email}</a></td><td>{PLAN[x.plan]}</td><td className="num right">{int(x.calls)}</td><td className="num right">{aud(x.nowCents)}</td><td className="num right">{aud(x.newCents)}</td><td className="num right">{x.changePct > 0 ? "+" : ""}{pct(x.changePct)}</td><td className="num right">{aud(x.atRiskCents)}</td><td>{x.cheaperOn ? PLAN[x.cheaperOn] : ""}</td></tr>)}
          </tbody></table></div>
          {r.total > 40 && <p className="none">{plural(r.total - 40, "more account")} in the export.</p>}
        </section>
      </div>
    </div>
  );
}

interface Levers { proPrice: number; businessPrice: number; freeQuota: number; trialDays: number; overageCents: number; partnerShare: number; monthlyInstalls: number; installGrowth: number }
interface Proj { months: { month: number; mrrCents: number }[]; summary: { month12MrrCents: number; month12Paying: number; installToPaid: number; arpaCents: number; revenue12mCents: number; partnerCost12mCents: number } }
const SLIDERS: [keyof Levers, string, number, number, number, (v: number) => string][] = [
  ["proPrice", "Pro price", 9, 79, 1, (v) => `A$${v}`], ["businessPrice", "Business price", 39, 199, 5, (v) => `A$${v}`],
  ["freeQuota", "Free calls a month", 0, 300, 10, int], ["trialDays", "Trial length", 0, 30, 1, (v) => (v ? plural(v, "day") : "No trial")],
  ["overageCents", "Extra call on Pro", 0, 10, 0.5, (v) => `${v}c`], ["partnerShare", "Installs through partners", 0, 0.6, 0.05, (v) => pct(v)],
  ["monthlyInstalls", "New installs a month", 200, 5000, 10, int], ["installGrowth", "Install growth a month", 0, 0.25, 0.01, (v) => pct(v)],
];

function Projection() {
  const init = useApi<{ levers: Levers; projection: Proj }>("/api/gtm/simulator");
  const [levers, setLevers] = useState<Levers>();
  const [res, setRes] = useState<{ baseline: Proj; scenario: Proj }>();
  useEffect(() => { if (init.data && !levers) { setLevers(init.data.levers); setRes({ baseline: init.data.projection, scenario: init.data.projection }); } }, [init.data, levers]);
  useEffect(() => {
    if (!levers) return;
    let on = true;
    const t = setTimeout(() => api<{ baseline: Proj; scenario: Proj }>("/api/gtm/simulate", levers).then((x) => { if (on) setRes(x); }, () => {}), 120);
    return () => { on = false; clearTimeout(t); };
  }, [levers]);
  const data = useMemo(() => res?.scenario.months.map((m, i) => ({ x: `${m.month}`, scenario: m.mrrCents, today: res.baseline.months[i].mrrCents })) ?? [], [res]);
  if (init.error) return <Failed error={init.error} retry={init.reload} />;
  if (!levers || !res || !init.data) return <Loading rows={10} />;
  const a = res.baseline.summary, b = res.scenario.summary, was = init.data.levers;
  const lines: [string, string, string][] = [
    ["Monthly revenue, month 12", aud(a.month12MrrCents, 0), aud(b.month12MrrCents, 0)], ["Paying accounts, month 12", int(a.month12Paying), int(b.month12Paying)],
    ["Install to paid", pct(a.installToPaid, 1), pct(b.installToPaid, 1)], ["Revenue per account", aud(a.arpaCents), aud(b.arpaCents)],
    ["Revenue, 12 months", aud(a.revenue12mCents, 0), aud(b.revenue12mCents, 0)], ["Paid to partners, 12 months", aud(a.partnerCost12mCents, 0), aud(b.partnerCost12mCents, 0)],
  ];
  return (
    <div className="pricing">
      <form className="levers" onSubmit={(e) => e.preventDefault()} aria-label="Assumptions">
        {SLIDERS.map(([k, label, min, max, step, fmt]) => (
          <label className="field" key={k}><span>{label} <b className={`num ${levers[k] !== was[k] ? "edited" : ""}`}>{fmt(levers[k])}</b></span>
            <input type="range" aria-label={label} aria-valuetext={fmt(levers[k])} min={min} max={max} step={step} value={levers[k]} onChange={(e) => setLevers({ ...levers, [k]: Number(e.target.value) })} /></label>
        ))}
        {SLIDERS.some(([k]) => levers[k] !== was[k]) && <button type="button" className="btn" onClick={() => setLevers(was)}>Reset</button>}
      </form>
      <div className="result">
        <p className="answer">{Math.abs(b.month12MrrCents - a.month12MrrCents) < 100 ? <><b>{aud(b.month12MrrCents, 0)}</b> a month in month 12</> : <><b className={b.month12MrrCents < a.month12MrrCents ? "bad" : ""}>{signedAud(b.month12MrrCents - a.month12MrrCents)}</b> a month in month 12</>}</p>
        <Chart kind="lines" title="Monthly revenue by month" data={data} fmt={(n) => aud(n, 0)} height={260} series={[{ key: "scenario", label: "New", color: "var(--c1)" }, { key: "today", label: "Today's prices", color: "var(--c3)", dashed: true }]} />
        <table className="plain"><thead><tr><th><span className="sr">Measure</span></th><th className="right">Today</th><th className="right">New</th></tr></thead><tbody>{lines.map(([k, x, y]) => <tr key={k}><th scope="row">{k}</th><td className="num right">{x}</td><td className="num right">{y}</td></tr>)}</tbody></table>
      </div>
    </div>
  );
}
