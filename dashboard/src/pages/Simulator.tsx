import { useEffect, useRef, useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { aud, get, int, pct, post, type Levers, type Projection } from "../api";
import { axis, Card, ChartTip, Kpi, Legend, Loading } from "../components/ui";

interface Init { levers: Levers; baseline: Record<string, number>; projection: Projection }

const SLIDERS: { key: keyof Levers; label: string; min: number; max: number; step: number; fmt: (v: number) => string; help: string }[] = [
  { key: "proPrice", label: "Pro price", min: 9, max: 79, step: 1, fmt: (v) => `A$${v}/mo`, help: "Incl. GST" },
  { key: "businessPrice", label: "Business price", min: 39, max: 199, step: 5, fmt: (v) => `A$${v}/mo`, help: "Incl. GST" },
  { key: "freeQuota", label: "Free tool calls / month", min: 0, max: 300, step: 10, fmt: (v) => int(v), help: "More = easier activation, less paywall pressure" },
  { key: "trialDays", label: "Pro trial length", min: 0, max: 30, step: 1, fmt: (v) => (v ? `${v} days` : "No trial"), help: "No card required" },
  { key: "overageCents", label: "Pro overage per call", min: 0, max: 10, step: 0.5, fmt: (v) => `${v}¢`, help: "Above 1,000 included calls" },
  { key: "partnerShare", label: "Installs via agency partners", min: 0, max: 0.6, step: 0.05, fmt: (v) => pct(v, 0), help: "Higher conversion, partner payouts" },
  { key: "monthlyInstalls", label: "New installs / month", min: 200, max: 5000, step: 100, fmt: (v) => int(v), help: "Month 1 of the projection" },
  { key: "installGrowth", label: "Install growth / month", min: 0, max: 0.25, step: 0.01, fmt: (v) => pct(v, 0), help: "Compounding" },
];

function delta(a: number, b: number, fmt: (x: number) => string, higherIsGood = true) {
  const d = a - b;
  if (Math.abs(d) < Math.max(1e-9, Math.abs(b) * 1e-4)) return { text: "no change", good: true, neutral: true };
  return { text: `${d > 0 ? "+" : "−"}${fmt(Math.abs(d))}`, good: d > 0 === higherIsGood, neutral: false };
}

export default function Simulator() {
  const [init, setInit] = useState<Init>();
  const [levers, setLevers] = useState<Levers>();
  const [res, setRes] = useState<{ baseline: Projection; scenario: Projection }>();
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    get<Init>("/api/gtm/simulator").then((i) => { setInit(i); setLevers(i.levers); setRes({ baseline: i.projection, scenario: i.projection }); });
  }, []);
  useEffect(() => {
    if (!levers) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => post<{ baseline: Projection; scenario: Projection }>("/api/gtm/simulate", levers).then(setRes), 120);
  }, [levers]);
  if (!init || !levers || !res) return <Loading />;

  const b = res.baseline.summary, s = res.scenario.summary;
  const series = res.scenario.months.map((m, i) => ({ month: `M${m.month}`, scenario: m.mrrCents, baseline: res.baseline.months[i].mrrCents }));
  const changed = SLIDERS.filter((x) => levers[x.key] !== init.levers[x.key]);

  return (
    <div className="grid gap-5 xl:grid-cols-[340px_1fr]">
      <Card title="Levers" subtitle="Drag to test a pricing or packaging change" right={changed.length ? <button className="text-[12px] font-medium underline" style={{ color: "var(--brand)" }} onClick={() => setLevers(init.levers)}>Reset</button> : undefined}>
        <div className="space-y-4">
          {SLIDERS.map((x) => (
            <label key={x.key} className="block">
              <div className="flex items-baseline justify-between text-[13px]">
                <span className="font-medium">{x.label}</span>
                <span className="num font-semibold" style={{ color: levers[x.key] !== init.levers[x.key] ? "var(--brand)" : undefined }}>{x.fmt(levers[x.key])}</span>
              </div>
              <input type="range" min={x.min} max={x.max} step={x.step} value={levers[x.key]} aria-label={x.label}
                onChange={(e) => setLevers({ ...levers, [x.key]: Number(e.target.value) })} />
              <div className="faint text-[11px]">{x.help}</div>
            </label>
          ))}
        </div>
      </Card>

      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi label="MRR in month 12" value={aud(s.month12MrrCents)} delta={delta(s.month12MrrCents, b.month12MrrCents, (x) => aud(x))} hint="vs today's pricing" />
          <Kpi label="Paying accounts, month 12" value={int(s.month12Paying)} delta={delta(s.month12Paying, b.month12Paying, int)} />
          <Kpi label="Install → paid" value={pct(s.installToPaid, 2)} delta={delta(s.installToPaid, b.installToPaid, (x) => `${(x * 100).toFixed(2)} pts`)} />
          <Kpi label="ARPA (net)" value={aud(s.arpaCents, 2)} delta={delta(s.arpaCents, b.arpaCents, (x) => aud(x, 2))} />
        </div>
        <Card title="Projected MRR, next 12 months" subtitle="Net of GST and partner payouts. Baseline = current price book, calibrated on the observed funnel." right={<Legend items={[{ label: "Scenario", color: "var(--s1)" }, { label: "Baseline", color: "var(--ink-3)", dashed: true }]} />}>
          <ResponsiveContainer width="100%" height={280}>
            <LineChart data={series}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="month" {...axis} />
              <YAxis {...axis} width={64} tickFormatter={(v) => aud(v)} />
              <Tooltip cursor={{ stroke: "var(--ink-3)", strokeDasharray: "3 3" }} content={<ChartTip fmt={(v: number) => aud(v)} />} />
              <Line dataKey="baseline" name="Baseline" stroke="var(--ink-3)" strokeWidth={2} strokeDasharray="5 4" dot={false} isAnimationActive={false} />
              <Line dataKey="scenario" name="Scenario" stroke="var(--s1)" strokeWidth={2} dot={false} isAnimationActive={false} activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--surface)" }} />
            </LineChart>
          </ResponsiveContainer>
        </Card>
        <div className="grid gap-5 lg:grid-cols-2">
          <Card title="Funnel under this scenario">
            <dl className="grid grid-cols-2 gap-y-2 text-[13px]">
              <dt className="muted">Activation</dt><dd className="num text-right">{pct(s.activation)} <span className="faint">(now {pct(b.activation)})</span></dd>
              <dt className="muted">Trial → paid</dt><dd className="num text-right">{pct(s.trialToPaid)} <span className="faint">(now {pct(b.trialToPaid)})</span></dd>
              <dt className="muted">12-month revenue</dt><dd className="num text-right">{aud(s.revenue12mCents)}</dd>
              <dt className="muted">12-month partner payouts</dt><dd className="num text-right">{aud(s.partnerCost12mCents)}</dd>
            </dl>
          </Card>
          <Card title="Assumptions (test these at launch)">
            <ul className="muted list-disc space-y-1 pl-4 text-[12px]">
              <li>Trial→paid price elasticity −1.1; churn elasticity +0.5.</li>
              <li>Free quota lifts activation with diminishing returns (1−e<sup>−q/30</sup>) but cuts paywall pressure (e<sup>−Δq/120</sup>).</li>
              <li>No trial: conversion ×0.55; 14 days is the peak, longer trials lose urgency.</li>
              <li>Partner installs: activation ×1.35, conversion ×1.2, 45% reseller (30% discount) / 55% referral (20% share).</li>
              <li>Baseline rates are measured from the funnel on the Overview page.</li>
            </ul>
          </Card>
        </div>
      </div>
    </div>
  );
}
