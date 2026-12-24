import { useState } from "react";
import { PLAN, aud, day, int, month as monthName, pct, useApi, type PlanId } from "../api";
import { Card, Chart, Failed, Head, Loading, Pill, Segmented, initials } from "../components/ui";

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
  if (failed) return <div className="page"><Head title="Growth" /><div className="card"><Failed error={failed.error!} retry={failed.reload} /></div></div>;
  if (!o.data || !f.data || !r.data || !p.data || !u.data) return <div className="page"><Head title="Growth" /><div className="card"><Loading rows={14} /></div></div>;
  const series = by === "plan"
    ? [{ key: "pro", label: "Pro", color: "var(--c1)" }, { key: "business", label: "Business", color: "var(--c2)" }, { key: "usage", label: "Extra calls", color: "var(--c3)" }]
    : [{ key: "marketplace", label: "Directory", color: "var(--c1)" }, { key: "direct", label: "Website", color: "var(--c2)" }, { key: "partner", label: "Partners", color: "var(--c3)" }];
  const channels = f.data.byChannel;
  const top = f.data.all[0].count, paid = f.data.all.at(-1)!;
  return (
    <div className="page">
      <Head title="Growth" sub="From install to paid" />
      <div className="grid revenue">
        <section className="card">
          <div className="card-head"><div><p className="muted">Monthly revenue, ex GST</p><p className="figure num">{aud(o.data.mrrCents, 0)}</p></div><div className="end"><Segmented label="Split by" value={by} options={[["plan", "Plan"], ["channel", "Channel"]]} onChange={setBy} /></div></div>
          <Chart kind="columns" title="Monthly revenue" data={r.data.months.map((m) => ({ ...m, x: monthName(m.month) }))} series={series} fmt={(n) => aud(n, 0)} height={270} />
        </section>
        <dl className="card side-stats">
          <div><dt><i className="dot" />Paying accounts</dt><dd>{int(o.data.payingAccounts)}</dd></div>
          <div><dt><i className="dot" style={{ background: "var(--trial)" }} />In trial</dt><dd>{int(o.data.trialingAccounts)}</dd></div>
          <div><dt><i className="dot" style={{ background: "var(--c2)" }} />Revenue per account</dt><dd>{aud(o.data.arpaCents)}</dd></div>
          <div><dt><i className="dot" style={{ background: "var(--due)" }} />Lost in 30 days</dt><dd>{pct(o.data.churn30d, 1)}</dd></div>
        </dl>
      </div>

      <div className="grid funnel-row">
        <Card title="Install to paid" icon="filter" end={<Pill tone="accent">{pct(paid.fromTop, 1)} pay</Pill>}>
          <ol className="funnel">{f.data.all.map((s, i) => <li key={s.stage}><span>{s.label}</span><div><i style={{ width: `${Math.max(3, (s.count / top) * 100)}%`, opacity: 1 - i * 0.13 }} /><b className="num">{int(s.count)}</b></div><Pill>{i ? `${pct(s.fromPrevious)} go on` : "All"}</Pill></li>)}</ol>
        </Card>
        <Card title="By channel" icon="layers">
          <ul className="channels">{channels.map((c) => { const last = c.stages.at(-1)!; return <li key={c.channel} className="well"><div><b>{CHANNEL[c.channel] ?? c.channel}</b><span className="muted small num">{int(c.stages[0].count)} installs</span></div><div className="bars" aria-hidden="true">{c.stages.map((s) => <i key={s.stage} style={{ height: `${Math.max(4, s.fromTop * 100)}%` }} title={`${s.label}: ${pct(s.fromTop, 1)}`} />)}</div><div className="right"><b className="num">{pct(last.fromTop, 1)}</b><span className="muted small">pay</span></div></li>; })}</ul>
        </Card>
      </div>

      <div className="grid funnel-row">
        <Card title="Installs a week" icon="plug"><Chart kind="lines" title="Installs a week" data={r.data.installs.map((w) => ({ ...w, x: day(w.week) }))} every={Math.ceil(r.data.installs.length / 5)} fmt={int} series={[{ key: "AU", label: "Australia", color: "var(--c1)" }, { key: "NZ", label: "New Zealand", color: "var(--c2)" }, { key: "GB", label: "UK", color: "var(--trial)" }]} /></Card>
        <section className="card hero offer"><Pill icon="sparkles">Upgrade offer in the chat</Pill>
          <div className="ring"><svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="50" /><circle className="on" cx="60" cy="60" r="50" pathLength={100} strokeDasharray={`${o.data.upgradePromptToTrialOrPaid * 100} 100`} /></svg><p className="big num">{pct(o.data.upgradePromptToTrialOrPaid)}</p></div>
          <p className="muted">of the {int(o.data.upgradePrompts)} accounts that saw it started a trial or paid. {int(u.data.freeAccountsNearCap)} free accounts were within 5 calls of the limit.</p></section>
      </div>

      <Card title="Partners" icon="partners" flush end={<span className="muted">{p.data[0] ? monthName(p.data[0].month, true) : ""}</span>}>
        <div className="scroll"><table><thead><tr><th>Partner</th><th>Model</th><th className="right">Clients</th><th className="right">Paying</th><th className="right">Clients pay, inc GST</th><th className="right">We keep, ex GST</th><th className="right">Partner earns, ex GST</th></tr></thead><tbody>
          {p.data.map((x) => <tr key={x.id}><td><div className="named"><span className="avatar" aria-hidden="true">{initials(x.name)}</span><div><b>{x.name}</b><span className="sub">{x.region}{x.whiteLabel && `, as ${x.whiteLabel}`}</span></div></div></td><td><Pill tone={x.model === "reseller" ? "accent" : ""}>{x.model === "reseller" ? "Reseller" : "Referral"}</Pill></td><td className="num right">{int(x.clients)}</td><td className="num right">{int(x.paying)}</td><td className="num right">{aud(x.retailCents, 0)}</td><td className="num right"><b>{aud(x.netCents, 0)}</b></td><td className="num right">{aud(x.earningsCents, 0)}</td></tr>)}
        </tbody></table></div>
      </Card>

      <section className="usage"><h2>Usage in {monthName(u.data.month, true)}</h2>
        <div className="grid g3">{(["free", "pro", "business"] as PlanId[]).map((k) => u.data!.plans.find((x) => x.plan === k)).filter((x) => !!x).map((x) => (
          <article key={x.plan} className="card"><div className="card-head"><h3>{PLAN[x.plan]}</h3><span className="end muted small num">{int(x.accounts)} accounts</span></div>
            <p><b className="figure num">{int(x.callsPerAccount)}</b> <span className="muted">of {int(x.included)} calls each</span></p><div className="bar"><i style={{ width: `${Math.min(100, (x.callsPerAccount / x.included) * 100)}%` }} /></div>
            <dl className="pairs"><div><dt>All calls</dt><dd>{int(x.calls)}</dd></div><div><dt>Above allowance</dt><dd>{int(x.inOverage)}</dd></div><div><dt>Extra revenue</dt><dd>{aud(x.overageRevenueCents, 0)}</dd></div></dl></article>
        ))}</div>
      </section>
    </div>
  );
}
