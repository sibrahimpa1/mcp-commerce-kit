import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { aud, get, int, pct, type Overview, type UsageRes } from "../api";
import { axis, Card, ChartTip, Kpi, Legend, Loading, monthLabel } from "../components/ui";

const PLAN_NAME: Record<string, string> = { free: "Free", pro: "Pro", business: "Business" };

export default function Usage() {
  const [u, setU] = useState<UsageRes>();
  const [o, setO] = useState<Overview>();
  useEffect(() => {
    const load = () => { get<UsageRes>("/api/gtm/usage").then(setU); get<Overview>("/api/gtm/overview").then(setO); };
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);
  if (!u || !o) return <Loading />;
  const order = ["free", "pro", "business"];
  const plans = [...u.plans].sort((a, b) => order.indexOf(a.plan) - order.indexOf(b.plan)).map((p) => ({ ...p, name: PLAN_NAME[p.plan] ?? p.plan }));
  const pro = plans.find((p) => p.plan === "pro");
  const free = plans.find((p) => p.plan === "free");
  const live = u.liveToolCalls;
  const tools = [...new Set(live.map((l) => l.tool))];

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label="Free accounts near the cap" value={int(u.freeAccountsNearCap)} hint={`of ${int(free?.accounts ?? 0)} free, ${monthLabel(u.month)}`} />
        <Kpi label="Pro accounts in overage" value={pro ? pct(pro.inOverage / Math.max(1, pro.accounts)) : "–"} hint={`${int(pro?.inOverage ?? 0)} accounts`} />
        <Kpi label="Usage revenue" value={aud(o.usageRevenueLastMonthCents)} hint={`${monthLabel(u.month)}, ex GST`} />
        <Kpi label="Paywall → trial or paid" value={pct(o.upgradePromptToTrialOrPaid)} hint={`${int(o.upgradePrompts)} prompts shown`} />
      </div>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Tool calls per account vs plan allowance" subtitle={`Average calls in ${monthLabel(u.month)} against the calls included in each plan`} right={<Legend items={[{ label: "Used (avg)", color: "var(--s1)" }, { label: "Included", color: "var(--s2)" }]} />}>
          <ResponsiveContainer width="100%" height={250}>
            <BarChart data={plans} barCategoryGap="30%" barGap={2}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="name" {...axis} />
              <YAxis {...axis} width={48} tickFormatter={(v) => int(v)} />
              <Tooltip cursor={{ fill: "var(--surface-2)" }} content={<ChartTip fmt={(v: number) => int(v)} />} />
              <Bar isAnimationActive={false} dataKey="callsPerAccount" name="Used (avg)" fill="var(--s1)" radius={[4, 4, 0, 0]} maxBarSize={36} />
              <Bar isAnimationActive={false} dataKey="included" name="Included" fill="var(--s2)" radius={[4, 4, 0, 0]} maxBarSize={36} />
            </BarChart>
          </ResponsiveContainer>
          <p className="faint mt-2 text-[12px]">The included allowance sits above typical use on purpose: overage is a tail, not the main revenue line, so heavy months never feel like a penalty.</p>
        </Card>
        <Card title="Tool calls on this server" subtitle="Live calls by outcome: served, gated by plan, or over the free quota">
          {live.length === 0 ? (
            <p className="muted text-[13px]">No live calls yet. Run the demo client (<code>npm run demo</code>) or connect Claude.</p>
          ) : (
            <table className="w-full text-[13px]">
              <thead><tr className="faint text-left text-[11px] uppercase tracking-wide"><th className="pb-2 font-semibold">Tool</th><th className="pb-2 text-right font-semibold">Served</th><th className="pb-2 text-right font-semibold">Gated</th><th className="pb-2 text-right font-semibold">Over quota</th></tr></thead>
              <tbody>
                {tools.map((t) => {
                  const n = (o: string) => live.find((l) => l.tool === t && l.outcome === o)?.n ?? 0;
                  return (
                    <tr key={t} className="border-t" style={{ borderColor: "var(--line)" }}>
                      <td className="py-1.5"><code className="text-[12px]">{t}</code></td>
                      <td className="num py-1.5 text-right">{n("ok")}</td><td className="num py-1.5 text-right">{n("gated")}</td><td className="num py-1.5 text-right">{n("quota")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  );
}
