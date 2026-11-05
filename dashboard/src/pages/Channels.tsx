import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { aud, get, int, pct, type FunnelRes, type PartnerRow, type RevenueRes } from "../api";
import { axis, Card, ChartTip, Legend, Loading, monthLabel } from "../components/ui";

const CH = [
  { key: "marketplace", label: "Claude directory / plugin", color: "var(--s1)" },
  { key: "direct", label: "Direct (website)", color: "var(--s2)" },
  { key: "partner", label: "AI agency partners", color: "var(--s3)" },
] as const;

/** Unit economics of one Pro client (A$29 incl. GST) under each channel model. */
function Economics() {
  const retail = 2900, net = Math.round((retail * 10) / 11);
  const rows = [
    { model: "Direct / marketplace", desc: "We bill the client at retail.", ours: net, theirs: 0 },
    { model: "Referral partner", desc: "We bill retail; partner earns 20% for 12 months.", ours: net - Math.round(net * 0.2), theirs: Math.round(net * 0.2) },
    { model: "Reseller partner", desc: "Partner buys at 30% off and sets its own price.", ours: net - Math.round(net * 0.3), theirs: Math.round(net * 0.3) },
  ];
  return (
    <table className="w-full text-[13px]">
      <thead>
        <tr className="faint text-left text-[11px] uppercase tracking-wide">
          <th className="pb-2 font-semibold">Model</th><th className="pb-2 text-right font-semibold">Our net / mo</th><th className="pb-2 text-right font-semibold">Partner / mo</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.model} className="border-t" style={{ borderColor: "var(--line)" }}>
            <td className="py-2"><b className="font-medium">{r.model}</b><div className="faint text-[12px]">{r.desc}</div></td>
            <td className="num py-2 text-right">{aud(r.ours, 2)}</td>
            <td className="num py-2 text-right">{r.theirs ? aud(r.theirs, 2) : "–"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function Channels() {
  const [f, setF] = useState<FunnelRes>();
  const [r, setR] = useState<RevenueRes>();
  const [p, setP] = useState<PartnerRow[]>();
  useEffect(() => {
    get<FunnelRes>("/api/gtm/funnel").then(setF);
    get<RevenueRes>("/api/gtm/revenue").then(setR);
    get<PartnerRow[]>("/api/gtm/partners").then(setP);
  }, []);
  if (!f || !r || !p) return <Loading />;

  const stages = f.all.slice(1).map((s) => {
    const row: Record<string, string | number> = { label: s.label };
    for (const c of f.byChannel) row[c.channel] = c.stages.find((x) => x.stage === s.stage)!.fromTop;
    return row;
  });
  const months = r.months.map((m) => ({ ...m, label: monthLabel(m.month) }));

  return (
    <div className="space-y-5">
      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Conversion by acquisition channel" subtitle="Share of installs that reach each stage" right={<Legend items={CH.map((c) => ({ label: c.label, color: c.color }))} />}>
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={stages} barCategoryGap="22%" barGap={2}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="label" {...axis} interval={0} />
              <YAxis {...axis} width={44} tickFormatter={(v) => pct(v, 0)} />
              <Tooltip cursor={{ fill: "var(--surface-2)" }} content={<ChartTip fmt={(v: number) => pct(v)} />} />
              {CH.map((c) => <Bar isAnimationActive={false} key={c.key} dataKey={c.key} name={c.label} fill={c.color} radius={[4, 4, 0, 0]} maxBarSize={22} />)}
            </BarChart>
          </ResponsiveContainer>
          <p className="faint mt-2 text-[12px]">Agency-sourced clients activate and pay far more often: someone sets them up. That is why the channel is worth a revenue share.</p>
        </Card>
        <Card title="MRR by channel" subtitle="Ex GST, before partner payouts" right={<Legend items={CH.map((c) => ({ label: c.label, color: c.color }))} />}>
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={months} barCategoryGap="28%">
              <CartesianGrid vertical={false} />
              <XAxis dataKey="label" {...axis} />
              <YAxis {...axis} width={56} tickFormatter={(v) => aud(v)} />
              <Tooltip cursor={{ fill: "var(--surface-2)" }} content={<ChartTip fmt={(v: number) => aud(v)} />} />
              {CH.map((c, i) => <Bar isAnimationActive={false} key={c.key} dataKey={c.key} name={c.label} stackId="c" fill={c.color} stroke="var(--surface)" strokeWidth={2} radius={i === CH.length - 1 ? [4, 4, 0, 0] : undefined} />)}
            </BarChart>
          </ResponsiveContainer>
        </Card>
      </div>

      <div className="grid gap-5 lg:grid-cols-5">
        <Card className="lg:col-span-3" title="Agency partners" subtitle={`Settlement for ${p[0] ? monthLabel(p[0].month) : "last month"}. Resellers can white-label the connector name their clients see.`}>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-[13px]">
              <thead>
                <tr className="faint text-left text-[11px] uppercase tracking-wide">
                  <th className="pb-2 font-semibold">Partner</th><th className="pb-2 font-semibold">Model</th>
                  <th className="pb-2 text-right font-semibold">Clients</th><th className="pb-2 text-right font-semibold">Paying</th>
                  <th className="pb-2 text-right font-semibold">Client spend</th><th className="pb-2 text-right font-semibold">Our net</th><th className="pb-2 text-right font-semibold">Partner earns</th>
                </tr>
              </thead>
              <tbody>
                {p.map((x) => (
                  <tr key={x.id} className="border-t" style={{ borderColor: "var(--line)" }}>
                    <td className="py-2"><b className="font-medium">{x.name}</b>{x.whiteLabel && <div className="faint text-[12px]">White label: {x.whiteLabel}</div>}</td>
                    <td className="py-2"><span className="rounded-full px-2 py-0.5 text-[12px]" style={{ background: "var(--surface-2)" }}>{x.model}</span> <span className="faint text-[12px]">{x.region}</span></td>
                    <td className="num py-2 text-right">{int(x.clients)}</td>
                    <td className="num py-2 text-right">{int(x.paying)}</td>
                    <td className="num py-2 text-right">{aud(x.retailCents)}</td>
                    <td className="num py-2 text-right">{aud(x.netCents)}</td>
                    <td className="num py-2 text-right">{aud(x.earningsCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
        <Card className="lg:col-span-2" title="Per-client economics" subtitle="One Pro client: A$29.00 incl. GST = A$26.36 net">
          <Economics />
          <p className="faint mt-3 text-[12px]">Resellers trade margin for distribution and own billing (no checkout friction). Referrers keep us on the invoice and in the customer relationship.</p>
        </Card>
      </div>
    </div>
  );
}
