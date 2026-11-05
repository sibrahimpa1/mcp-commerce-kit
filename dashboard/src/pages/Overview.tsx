import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { aud, get, int, pct, type FunnelRes, type LiveEvent, type Overview as O, type RevenueRes } from "../api";
import { axis, Card, ChartTip, dayLabel, Kpi, Legend, Loading, monthLabel } from "../components/ui";

const RAMP = ["var(--seq-1)", "var(--seq-2)", "var(--seq-3)", "var(--seq-4)", "var(--seq-5)"];

export function Funnel({ stages }: { stages: FunnelRes["all"] }) {
  const max = stages[0]?.count || 1;
  return (
    <ol className="space-y-2.5" aria-label="Acquisition funnel">
      {stages.map((s, i) => (
        <li key={s.stage} className="grid grid-cols-[150px_1fr_120px] items-center gap-3 text-[13px] max-sm:grid-cols-[110px_1fr_90px]">
          <span className="muted truncate">{s.label}</span>
          <div className="h-7 rounded-md" style={{ background: "var(--surface-2)" }} title={`${s.label}: ${int(s.count)} (${pct(s.fromTop)} of installs)`}>
            <div className="h-full rounded-md" style={{ width: `${Math.max(1.5, (s.count / max) * 100)}%`, background: RAMP[i] }} />
          </div>
          <span className="num text-right">
            <b className="font-semibold">{int(s.count)}</b>
            {/* Paid includes accounts that skipped the trial (direct upgrade, reseller-provisioned),
                so its step rate isn't a trial conversion: show it as a share of installs instead. */}
            {i > 0 && i < stages.length - 1 && <span className="faint"> · {pct(s.fromPrevious, 0)}</span>}
            {i === stages.length - 1 && <span className="faint"> · {pct(s.fromTop, 1)} of all</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

const EVENT_LABEL: Record<string, string> = {
  installed: "connected Wattle", first_call: "made a first tool call", activated: "activated", upgrade_prompt: "hit a paywall",
  trial_started: "started a Pro trial", checkout_started: "opened checkout", converted: "became a paying customer", churned: "cancelled",
};

export default function Overview() {
  const [o, setO] = useState<O>();
  const [f, setF] = useState<FunnelRes>();
  const [r, setR] = useState<RevenueRes>();
  const [ev, setEv] = useState<LiveEvent[]>([]);
  useEffect(() => {
    const load = () => {
      get<O>("/api/gtm/overview").then(setO);
      get<FunnelRes>("/api/gtm/funnel").then(setF);
      get<RevenueRes>("/api/gtm/revenue").then(setR);
      get<LiveEvent[]>("/api/gtm/events").then(setEv);
    };
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);
  if (!o || !f || !r) return <Loading />;

  const months = r.months.map((m) => ({ ...m, label: monthLabel(m.month) }));
  const weeks = r.installs;
  const firstWeekWith = (k: "NZ" | "GB") => weeks.find((w) => w[k] > 0)?.week;

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="MRR (net of GST)" value={aud(o.mrrCents)} hint={`ARR ${aud(o.arrCents)}`} />
        <Kpi label="Paying accounts" value={int(o.payingAccounts)} hint={`${int(o.trialingAccounts)} in trial`} />
        <Kpi label="Activation rate" value={pct(o.activationRate)} hint="installed → activated" />
        <Kpi label="Trial → paid" value={pct(o.trialToPaid)} hint="finished trials" />
        <Kpi label="Install → paid" value={pct(o.installToPaid)} hint={`${int(o.installs)} installs`} />
        <Kpi label="ARPA" value={aud(o.arpaCents, 2)} hint="per paying account / mo" />
      </div>

      <div className="grid gap-5 lg:grid-cols-5">
        <Card className="lg:col-span-3" title="Funnel: discovered → trialled → paid" subtitle="Unique accounts reaching each stage, all channels. Right: count · conversion from the step above.">
          <Funnel stages={f.all} />
          <p className="faint mt-4 text-[12px]">
            Activated = 3 successful calls across 2 tools, or a first invoice. {int(o.upgradePrompts)} in-chat upgrade prompts shown;{" "}
            {pct(o.upgradePromptToTrialOrPaid)} of accounts that saw one went on to a trial or a paid plan.
          </p>
        </Card>
        <Card className="lg:col-span-2" title="Live activity" subtitle="Real sign-ins and tool calls on this server (refreshes every 5 s)">
          {ev.length === 0 ? (
            <p className="muted text-[13px]">Nothing yet. Connect an MCP client to <code className="text-[12px]">{o.mcpUrl}</code> and events appear here.</p>
          ) : (
            <ul className="max-h-[230px] space-y-2 overflow-auto text-[13px]">
              {ev.map((e, i) => (
                <li key={i} className="flex justify-between gap-3">
                  <span className="truncate"><b className="font-medium">{e.email}</b> <span className="muted">{EVENT_LABEL[e.type] ?? e.type}</span></span>
                  <span className="faint num shrink-0">{new Date(e.created_at).toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit" })}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="MRR by plan" subtitle="Monthly recurring revenue, ex GST. Usage = metered calls above the included amount." right={<Legend items={[{ label: "Pro", color: "var(--s1)" }, { label: "Business", color: "var(--s2)" }, { label: "Usage", color: "var(--s3)" }]} />}>
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={months} barCategoryGap="28%">
              <CartesianGrid vertical={false} />
              <XAxis dataKey="label" {...axis} />
              <YAxis {...axis} width={56} tickFormatter={(v) => aud(v)} />
              <Tooltip cursor={{ fill: "var(--surface-2)" }} content={<ChartTip fmt={(v: number) => aud(v)} />} />
              <Bar isAnimationActive={false} dataKey="pro" name="Pro" stackId="m" fill="var(--s1)" stroke="var(--surface)" strokeWidth={2} />
              <Bar isAnimationActive={false} dataKey="business" name="Business" stackId="m" fill="var(--s2)" stroke="var(--surface)" strokeWidth={2} />
              <Bar isAnimationActive={false} dataKey="usage" name="Usage" stackId="m" fill="var(--s3)" stroke="var(--surface)" strokeWidth={2} radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </Card>
        <Card title="Installs per week by market" subtitle="AU launch first, New Zealand added in week 12, UK in week 18" right={<Legend items={[{ label: "Australia", color: "var(--s1)" }, { label: "New Zealand", color: "var(--s2)" }, { label: "UK", color: "var(--s3)" }]} />}>
          <ResponsiveContainer width="100%" height={240}>
            <LineChart data={weeks}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="week" {...axis} tickFormatter={dayLabel} minTickGap={28} />
              <YAxis {...axis} width={36} />
              <Tooltip cursor={{ stroke: "var(--ink-3)", strokeDasharray: "3 3" }} content={<ChartTip labelFmt={(d: string) => `Week of ${dayLabel(d)}`} />} />
              {firstWeekWith("NZ") && <ReferenceLine x={firstWeekWith("NZ")} stroke="var(--ink-3)" strokeDasharray="3 3" label={{ value: "NZ launch", position: "insideTopLeft", fill: "var(--ink-2)", fontSize: 11 }} />}
              {firstWeekWith("GB") && <ReferenceLine x={firstWeekWith("GB")} stroke="var(--ink-3)" strokeDasharray="3 3" label={{ value: "UK launch", position: "insideTopLeft", fill: "var(--ink-2)", fontSize: 11 }} />}
              <Line isAnimationActive={false} dataKey="AU" name="Australia" stroke="var(--s1)" strokeWidth={2} dot={false} activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--surface)" }} />
              <Line isAnimationActive={false} dataKey="NZ" name="New Zealand" stroke="var(--s2)" strokeWidth={2} dot={false} activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--surface)" }} />
              <Line isAnimationActive={false} dataKey="GB" name="UK" stroke="var(--s3)" strokeWidth={2} dot={false} activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--surface)" }} />
            </LineChart>
          </ResponsiveContainer>
        </Card>
      </div>
    </div>
  );
}
