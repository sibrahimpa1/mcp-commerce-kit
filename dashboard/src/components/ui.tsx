import type { ReactNode } from "react";

export function Card({ title, subtitle, children, right, className = "" }: { title?: string; subtitle?: string; children: ReactNode; right?: ReactNode; className?: string }) {
  return (
    <section className={`card p-5 ${className}`}>
      {(title || right) && (
        <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            {title && <h2 className="text-[15px] font-semibold tracking-tight">{title}</h2>}
            {subtitle && <p className="muted mt-0.5 text-[13px]">{subtitle}</p>}
          </div>
          {right}
        </header>
      )}
      {children}
    </section>
  );
}

export function Kpi({ label, value, hint, delta }: { label: string; value: string; hint?: string; delta?: { text: string; good: boolean; neutral?: boolean } }) {
  return (
    <div className="card px-4 py-3.5">
      <div className="muted text-[12px] font-medium">{label}</div>
      <div className="num mt-1 text-[24px] font-semibold tracking-tight">{value}</div>
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px]">
        {delta && (delta.neutral
          ? <span className="faint num">{delta.text}</span>
          : <span className="num font-medium" style={{ color: delta.good ? "var(--good)" : "var(--bad)" }}>{delta.good ? "▲" : "▼"} {delta.text}</span>)}
        {hint && <span className="faint">{hint}</span>}
      </div>
    </div>
  );
}

export function Legend({ items }: { items: { label: string; color: string; dashed?: boolean }[] }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px]" role="list">
      {items.map((i) => (
        <span key={i.label} className="muted inline-flex items-center gap-1.5" role="listitem">
          {i.dashed ? (
            <svg width="14" height="4" aria-hidden><line x1="0" y1="2" x2="14" y2="2" stroke={i.color} strokeWidth="2" strokeDasharray="3 2" /></svg>
          ) : (
            <span className="inline-block h-2.5 w-2.5 rounded-[3px]" style={{ background: i.color }} />
          )}
          {i.label}
        </span>
      ))}
    </div>
  );
}

/** Recharts tooltip in the house style: values in ink, a swatch carries identity. */
export function ChartTip({ active, payload, label, fmt, labelFmt }: any) {
  if (!active || !payload?.length) return null;
  return (
    <div className="card px-3 py-2 text-[12px] shadow-lg" style={{ borderRadius: 10 }}>
      <div className="mb-1 font-semibold">{labelFmt ? labelFmt(label) : label}</div>
      {payload
        .filter((p: any) => p.value !== undefined)
        .map((p: any) => (
          <div key={p.dataKey} className="flex items-center justify-between gap-6">
            <span className="muted inline-flex items-center gap-1.5">
              <span className="inline-block h-2 w-2 rounded-sm" style={{ background: p.color ?? p.fill }} />
              {p.name}
            </span>
            <span className="num font-medium">{fmt ? fmt(p.value, p.dataKey) : p.value}</span>
          </div>
        ))}
    </div>
  );
}

export const axis = { tickLine: false, axisLine: false, fontSize: 12 } as const;
export const monthLabel = (m: string) =>
  new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-AU", { month: "short", year: "2-digit", timeZone: "UTC" });
export const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-AU", { day: "numeric", month: "short", timeZone: "UTC" });

export function Loading() {
  return <div className="muted p-8 text-sm">Loading…</div>;
}
