import { useState } from "react";
import { PLAN, aud, day, int, month as monthName, pct, useApi, type PlanId } from "../api";
import { Chart, Failed, Loading, Segmented } from "../components/ui";

interface Stage { stage: string; label: string; count: number; fromPrevious: number; fromTop: number }
interface Overview { mrrCents: number; payingAccounts: number; trialingAccounts: number; arpaCents: number; churn30d: number; upgradePrompts: number; upgradePromptToTrialOrPaid: number }
interface Revenue { months: ({ month: string } & Record<"pro" | "business" | "usage" | "marketplace" | "direct" | "partner", number>)[]; installs: { week: string; AU: number; NZ: number; GB: number }[] }
interface Partner { id: string; name: string; model: string; whiteLabel: string | null; region: string; clients: number; paying: number; retailCents: number; netCents: number; earningsCents: number; month: string }
interface Usage { month: string; plans: { plan: PlanId; accounts: number; calls: number; callsPerAccount: number; included: number; inOverage: number; overageRevenueCents: number }[]; freeAccountsNearCap: number }
const CHANNEL: Record<string, string> = { marketplace: "Directory", direct: "Website", partner: "Partners" };

export default function Growth() {
  const o = useApi<Overview>("/api/gtm/overview", 30_000), f = useApi<{ all: Stage[]; byChannel: { channel: string; stages: Stage[] }[] }>("/api/gtm/funnel"), r = useApi<Revenue>("/api/gtm/revenue"), p = useApi<Partner[]>("/api/gtm/partners"), u = useApi<Usage>("/api/gtm/usage");
  const [by, setBy] = useState<"plan" | "channel">("plan");
  const failed = [o, f, r, p, u].find((x) => x.error && !x.data);
  if (failed) return <div className="page"><h1>Growth</h1><Failed error={failed.error!} retry={failed.reload} /></div>;
  if (!o.data || !f.data || !r.data || !p.data || !u.data) return <div className="page"><h1>Growth</h1><Loading rows={12} /></div>;
  const series = by === "plan"
    ? [{ key: "pro", label: "Pro", color: "var(--c1)" }, { key: "business", label: "Business", color: "var(--c2)" }, { key: "usage", label: "Extra calls", color: "var(--c3)" }]
    : [{ key: "marketplace", label: "Directory", color: "var(--c1)" }, { key: "direct", label: "Website", color: "var(--c2)" }, { key: "partner", label: "Partners", color: "var(--c3)" }];
  const channels = f.data.byChannel;
  return (
    <div className="page">
      <header className="page-head"><h1>Growth</h1><p className="lead">{aud(o.data.mrrCents, 0)} a month from {int(o.data.payingAccounts)} accounts, {int(o.data.trialingAccounts)} in trial</p></header>

      <section>
        <div className="section-head"><h3>From install to paid</h3></div>
        <div className="scroll"><table className="plain funnel"><thead><tr><th>Step</th><th colSpan={2}>Accounts</th><th className="right">Of all</th>{channels.map((c) => <th key={c.channel} className="right">{CHANNEL[c.channel] ?? c.channel}</th>)}</tr></thead><tbody>
          {f.data.all.map((s) => <tr key={s.stage}><th scope="row">{s.label}</th><td className="num right">{int(s.count)}</td><td className="bar"><i style={{ width: `${s.fromTop * 100}%` }} /></td><td className="num right">{pct(s.fromTop, 1)}</td>{channels.map((c) => <td key={c.channel} className="num right">{pct(c.stages.find((x) => x.stage === s.stage)!.fromTop, 1)}</td>)}</tr>)}
        </tbody></table></div>
        <p className="none">{pct(o.data.upgradePromptToTrialOrPaid)} of the {int(o.data.upgradePrompts)} accounts that saw an upgrade offer started a trial or paid.</p>
      </section>

      <div className="cols">
        <section><div className="section-head"><h3>Monthly revenue, ex GST</h3><Segmented label="Split by" value={by} options={[["plan", "Plan"], ["channel", "Channel"]]} onChange={setBy} /></div>
          <Chart kind="columns" title="Monthly revenue" data={r.data.months.map((m) => ({ ...m, x: monthName(m.month) }))} series={series} fmt={(n) => aud(n, 0)} /></section>
        <section><div className="section-head"><h3>Installs a week</h3></div>
          <Chart kind="lines" title="Installs a week" data={r.data.installs.map((w) => ({ ...w, x: day(w.week) }))} every={Math.ceil(r.data.installs.length / 5)} fmt={int} series={[{ key: "AU", label: "Australia", color: "var(--c1)" }, { key: "NZ", label: "New Zealand", color: "var(--c2)" }, { key: "GB", label: "UK", color: "var(--c3)" }]} /></section>
      </div>

      <section><div className="section-head"><h3>Partners, {p.data[0] ? monthName(p.data[0].month, true) : ""}</h3></div>
        <div className="scroll"><table className="plain grid-table"><thead><tr><th>Partner</th><th>Model</th><th>Market</th><th className="right">Clients</th><th className="right">Paying</th><th className="right">Clients pay, inc GST</th><th className="right">We keep, ex GST</th><th className="right">Partner earns, ex GST</th></tr></thead><tbody>
          {p.data.map((x) => <tr key={x.id}><td>{x.name}{x.whiteLabel && <span className="dim"> as {x.whiteLabel}</span>}</td><td>{x.model === "reseller" ? "Reseller" : "Referral"}</td><td>{x.region}</td><td className="num right">{int(x.clients)}</td><td className="num right">{int(x.paying)}</td><td className="num right">{aud(x.retailCents, 0)}</td><td className="num right">{aud(x.netCents, 0)}</td><td className="num right">{aud(x.earningsCents, 0)}</td></tr>)}
        </tbody></table></div></section>

      <section><div className="section-head"><h3>Usage by plan, {monthName(u.data.month, true)}</h3></div>
        <div className="scroll"><table className="plain grid-table"><thead><tr><th>Plan</th><th className="right">Accounts</th><th className="right">Calls</th><th className="right">Calls each</th><th className="right">Included</th><th className="right">Above allowance</th><th className="right">Extra revenue</th></tr></thead><tbody>
          {(["free", "pro", "business"] as PlanId[]).map((k) => u.data!.plans.find((x) => x.plan === k)).filter((x) => !!x).map((x) => <tr key={x.plan}><td>{PLAN[x.plan]}</td><td className="num right">{int(x.accounts)}</td><td className="num right">{int(x.calls)}</td><td className="num right">{int(x.callsPerAccount)}</td><td className="num right">{int(x.included)}</td><td className="num right">{int(x.inOverage)}</td><td className="num right">{aud(x.overageRevenueCents, 0)}</td></tr>)}
        </tbody></table></div>
        <p className="none">{int(u.data.freeAccountsNearCap)} free accounts were within 5 calls of the limit.</p></section>
    </div>
  );
}
