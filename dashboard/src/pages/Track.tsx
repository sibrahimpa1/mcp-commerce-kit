import { useId, useMemo, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { DAY, FEATURE, PLAN, aud, day, int, type Detail, type Rule, type Status, type PlanId } from "../api";
import { useWidth } from "../components/ui";

const LANE = { plan: 38, calls: 58, rule: 26, gap: 12, axis: 30, bill: 22 };
const tone = (status: Status, plan: PlanId) => (status === "past_due" ? "due" : status === "trialing" ? "trial" : status === "canceled" ? "gone" : plan);
const word = (status: Status, plan: PlanId) => (status === "past_due" ? `${PLAN[plan]}, overdue` : status === "trialing" ? "Pro trial" : status === "canceled" ? "Cancelled" : PLAN[plan]);
export const ruleText = (r: Rule) => (r.kind === "calls" ? `${int(r.amount! - (r.used ?? 0))} of ${int(r.amount!)} extra calls left` : r.kind === "plan" ? `${PLAN[r.plan!]} at no charge` : `${r.kind === "block" ? "No" : "Allow"} ${FEATURE[r.feature!].replace(/^(?!GST|ABN|BAS)./, (c) => c.toLowerCase())}`);

/**
 * The account over time: what it was on, what it used, what it was granted and
 * what will be charged. The needle moves into the forecast; the rest of the
 * page follows it.
 */
export function Track({ d, at, onMove }: { d: Detail; at: number; onMove: (t: number) => void }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const dragging = useRef(false);
  const id = useId();
  const now = Date.parse(d.account.now);
  const until = Date.parse(d.forecast.at(-1)!.to);
  const small = w < 620;
  const from = now - (small ? 28 : 80) * DAY;
  const L = small ? 0 : 84;
  const x = (t: number) => L + ((t - from) / (until - from)) * (w - L - 1);
  const rules = useMemo(() => d.rules.filter((r) => !r.revoked_at && (!r.ends_at || Date.parse(r.ends_at) > from)).slice(0, 4), [d.rules, from]);

  const yPlan = LANE.axis + 4, yCalls = yPlan + LANE.plan + LANE.gap, yBill = yCalls + LANE.calls + LANE.gap, yRules = yBill + LANE.bill + LANE.gap;
  const height = yRules + rules.length * (LANE.rule + 4) + (rules.length ? 4 : -LANE.gap) + 4;

  const clamp = (t: number) => Math.max(now, Math.min(until, t));
  const pick = (e: PointerEvent<SVGSVGElement>) => {
    const t = from + ((e.clientX - e.currentTarget.getBoundingClientRect().left - L) / (w - L)) * (until - from);
    onMove(t <= now + DAY / 2 ? now : clamp(now + Math.round((t - now) / DAY) * DAY));
  };
  const key = (e: KeyboardEvent) => {
    const by = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 7, PageDown: -7 }[e.key];
    if (e.key === "Home") onMove(now);
    else if (e.key === "End") onMove(until);
    else if (by) onMove(clamp(at + by * (e.shiftKey ? 7 : 1) * DAY));
    else return;
    e.preventDefault();
  };

  const months: number[] = [];
  for (let m = new Date(Date.UTC(new Date(from).getUTCFullYear(), new Date(from).getUTCMonth() + 1, 1)); m.getTime() < until; m.setUTCMonth(m.getUTCMonth() + 1)) months.push(m.getTime());

  const lane = [
    ...d.past.filter((s) => Date.parse(s.to) > from).map((s) => ({ a: Math.max(from, Date.parse(s.from)), b: Date.parse(s.to), status: s.status, plan: s.plan, future: false })),
    ...d.forecast.map((s) => ({ a: Date.parse(s.from), b: Date.parse(s.to), status: s.status, plan: s.status === "trialing" || s.status === "canceled" ? s.access.billedPlan : s.access.basis === "comp" ? s.access.billedPlan : s.access.plan, future: true })),
  ].reduce<{ a: number; b: number; status: Status; plan: PlanId; future: boolean }[]>((out, s) => {
    const last = out.at(-1);
    if (last && last.status === s.status && last.plan === s.plan && last.future === s.future) last.b = s.b; else out.push({ ...s });
    return out;
  }, []);

  const cycles = [...d.periods.map((p) => ({ ...p, projected: null as number | null })), { start: d.usage.start, end: d.usage.end, used: d.usage.used, included: d.access.included, projected: d.usage.projected as number | null }]
    .filter((p) => Date.parse(p.end) > from);

  const label = (y: number, h: number, t: string) => (small ? null : <text x={0} y={y + h / 2 + 4} className="lane">{t}</text>);

  return (
    <div className="track" ref={ref}>
      {w > 0 && (
        <svg width={w} height={height} role="group" aria-label="Account timeline"
          onPointerDown={(e) => { dragging.current = true; e.currentTarget.setPointerCapture(e.pointerId); pick(e); }}
          onPointerMove={(e) => { if (dragging.current) pick(e); }}
          onPointerUp={() => { dragging.current = false; }} onPointerCancel={() => { dragging.current = false; }}>
          <rect x={x(now)} y={LANE.axis} width={x(until) - x(now)} height={height - LANE.axis} className="future" rx={14} />
          <defs>{(["pro", "business", "trial", "due", "used"] as const).map((k) => <linearGradient key={k} id={`${id}${k}`} x1="0" y1="0" x2={k === "used" ? "0" : "1"} y2={k === "used" ? "1" : "0"}><stop className={`g1 ${k}`} /><stop className={`g2 ${k}`} offset="1" /></linearGradient>)}</defs>
          {months.map((m) => <g key={m}><line x1={x(m)} x2={x(m)} y1={LANE.axis} y2={height} className="grid-line" />{Math.abs(x(m) + 16 - x(at)) > 46 && <text x={x(m) + 4} y={18}>{new Date(m).toLocaleDateString("en-AU", { month: "short", timeZone: "UTC" })}</text>}</g>)}

          {label(yPlan, LANE.plan, "Plan")}
          {lane.map((s, i) => {
            const width = Math.max(1, x(s.b) - x(s.a) - 1), text = word(s.status, s.plan);
            return (
              <g key={i} className={`plan ${tone(s.status, s.plan)} ${s.future ? "next" : ""}`}>
                <title>{`${text}, ${day(s.a)} to ${day(s.b)}`}</title>
                <rect x={x(s.a)} y={yPlan} width={width} height={LANE.plan} rx={Math.min(10, width / 2)} fill={["pro", "business", "trial", "due"].includes(tone(s.status, s.plan)) ? `url(#${id}${tone(s.status, s.plan)})` : undefined} />
                {width > text.length * 7 + 12 && <text x={x(s.a) + 12} y={yPlan + 24}>{text}</text>}
              </g>
            );
          })}

          {label(yCalls, LANE.calls, "Calls")}
          {cycles.map((p) => {
            const a = Math.max(from, Date.parse(p.start)), b = Date.parse(p.end), width = Math.max(1, x(b) - x(a) - 1);
            const top = Math.max(p.included, p.used, p.projected ?? 0) || 1;
            const h = (n: number) => (LANE.calls * Math.min(n, top)) / top;
            const text = `${int(p.used)} / ${int(p.included)}`;
            return (
              <g key={p.start} className="calls" clipPath={`url(#${id}${p.start.slice(0, 10)})`}><clipPath id={`${id}${p.start.slice(0, 10)}`}><rect x={x(a)} y={yCalls} width={width} height={LANE.calls} rx={Math.min(10, width / 2)} /></clipPath>
                <title>{`${day(p.start)} to ${day(p.end)}: ${int(p.used)} calls, ${int(p.included)} included${p.projected ? `, on pace for ${int(p.projected)}` : ""}`}</title>
                <rect x={x(a)} y={yCalls} width={width} height={LANE.calls} className="box" />
                {p.projected !== null && p.projected > p.used && <rect x={x(a)} y={yCalls + LANE.calls - h(p.projected)} width={width} height={h(p.projected)} className="pace" />}
                <rect x={x(a)} y={yCalls + LANE.calls - h(p.used)} width={width} height={h(p.used)} className={p.used > p.included ? "used over" : "used"} fill={`url(#${id}used)`} />
                {top > p.included && <line x1={x(a)} x2={x(a) + width} y1={yCalls + LANE.calls - h(p.included)} y2={yCalls + LANE.calls - h(p.included)} className="limit" />}
                {width > text.length * 7 + 12 && <text x={x(a) + 12} y={yCalls + 18} className={p.used > p.included ? "in" : undefined}>{text}</text>}
              </g>
            );
          })}

          {label(yBill, LANE.bill, "Billing")}
          <line x1={L} x2={w} y1={yBill + LANE.bill / 2} y2={yBill + LANE.bill / 2} className="grid-line" />
          {d.invoices.filter((i) => Date.parse(i.created_at) > from && Date.parse(i.created_at) <= now).map((i) => (
            <g key={i.id} className={`mark ${i.status}`}><title>{`${day(i.created_at)}: ${aud(i.total_cents)}, ${i.status}`}</title><circle cx={x(Date.parse(i.created_at))} cy={yBill + LANE.bill / 2} r={6} /></g>
          ))}
          {d.steps.map((s, i) => (
            <g key={i} className={`mark next ${/fail|ended|cancel/.test(s.type) ? "open" : "paid"}`}><title>{`${day(s.at)}: ${s.detail}${s.invoice ? `, ${aud(s.invoice.totalCents)}` : ""}`}</title><circle cx={x(Date.parse(s.at))} cy={yBill + LANE.bill / 2} r={6} /></g>
          ))}

          {rules.length > 0 && label(yRules, LANE.rule, "Exceptions")}
          {rules.map((r, i) => {
            const a = Math.max(from, Date.parse(r.starts_at)), b = Math.min(until, r.ends_at ? Date.parse(r.ends_at) : until), y = yRules + i * (LANE.rule + 4);
            const text = ruleText(r), inside = x(b) - x(a) > text.length * 6.8 + 22, before = !inside && x(b) + text.length * 6.6 + 8 > w;
            return (
              <g key={r.id} className={`rule ${r.kind === "block" ? "block" : ""}`}>
                <title>{`${text}. ${r.reason}`}</title>
                <rect x={x(a)} y={y} width={Math.max(2, x(b) - x(a))} height={LANE.rule} rx={9} />
                <text x={inside ? x(a) + 12 : before ? x(a) - 6 : x(b) + 6} y={y + 17} textAnchor={before ? "end" : "start"} className={inside ? "in" : ""}>{text}</text>
              </g>
            );
          })}

          <g className="needle" tabIndex={0} role="slider" aria-label="Date" aria-valuemin={0} aria-valuemax={Math.round((until - now) / DAY)} aria-valuenow={Math.round((at - now) / DAY)} aria-valuetext={at === now ? "Now" : day(at)} onKeyDown={key}>
            <line x1={x(at)} x2={x(at)} y1={LANE.axis - 4} y2={height} />
            {(() => { const t = at === now ? "Now" : day(at); const tw = t.length * 7 + 24; const tx = Math.max(0, Math.min(w - tw, x(at) - tw / 2)); return <><rect x={tx} y={1} width={tw} height={26} rx={13} /><text x={tx + tw / 2} y={18} textAnchor="middle">{t}</text></>; })()}
          </g>
        </svg>
      )}
    </div>
  );
}
