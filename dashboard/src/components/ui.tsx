import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ApiError } from "../api";
import { ICONS, type IconName } from "../icons";

/** The paths are constants from icons.ts, never data. */
export const Icon = ({ name }: { name: IconName }) => <svg className="i" viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: ICONS[name] }} />;
export type Tone = "good" | "bad" | "warn" | "accent" | "";
export const Pill = ({ tone = "", icon, children }: { tone?: Tone; icon?: IconName; children: ReactNode }) => <span className={`pill ${tone}`}>{icon && <Icon name={icon} />}{children}</span>;
export const Tile = ({ tone = "", icon }: { tone?: Tone; icon: IconName }) => <span className={`tile ${tone}`}><Icon name={icon} /></span>;
export const initials = (name: string) => name.split(/[\s@.]+/).filter((w) => /^[\p{L}\p{N}]/u.test(w)).slice(0, 2).map((w) => [...w][0].toUpperCase()).join("");

export function Card({ title, icon, end, flush, className = "", children }: { title?: ReactNode; icon?: IconName; end?: ReactNode; flush?: boolean; className?: string; children: ReactNode }) {
  return (
    <section className={`card ${flush ? "flush" : ""} ${className}`}>
      {title && <div className="card-head"><h3 className={icon ? "chip" : ""}>{icon && <span className="ico"><Icon name={icon} /></span>}{title}</h3>{end && <div className="end actions">{end}</div>}</div>}
      {children}
    </section>
  );
}
export function Head({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return <header className="head"><div className="grow"><h1>{title}</h1>{sub && <p>{sub}</p>}</div>{children}</header>;
}
export const Kpi = ({ label, value, color, children }: { label: string; value: ReactNode; color: string; children?: ReactNode }) => (
  <div className="card kpi"><div className="label"><i className="dot" style={{ background: color }} />{label}</div><div className="row"><span className="value">{value}</span>{children}</div></div>
);

// --- Routing: #view or #view/id
export function useRoute(): [string, string | undefined] {
  const read = () => location.hash.slice(1).split("/") as string[];
  const [parts, set] = useState(read);
  useEffect(() => {
    const on = () => set(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return [parts[0], parts[1] ? decodeURIComponent(parts[1]) : undefined];
}
export const go = (view: string, id?: string | number) => { location.hash = id === undefined ? view : `${view}/${encodeURIComponent(id)}`; };

// --- One message at a time, announced to screen readers, with an optional action
interface Toast { text: string; bad?: boolean; action?: { label: string; run: () => void } }
const ToastContext = createContext<(t: Toast) => void>(() => {});
export const useToast = () => useContext(ToastContext);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, set] = useState<(Toast & { key: number }) | null>(null);
  const n = useRef(0);
  const show = useCallback((t: Toast) => set({ ...t, key: ++n.current }), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => set(null), toast.action ? 10_000 : 6000);
    return () => clearTimeout(t);
  }, [toast]);
  return (
    <ToastContext.Provider value={show}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toast && (
          <div className={`toast ${toast.bad ? "bad" : ""}`} key={toast.key}>
            <Icon name={toast.bad ? "alert" : "check"} /><span>{toast.text}</span>
            {toast.action && <button onClick={() => { toast.action!.run(); set(null); }}>{toast.action.label}</button>}
            <button aria-label="Dismiss" onClick={() => set(null)}><Icon name="x" /></button>
          </div>
        )}
      </div>
    </ToastContext.Provider>
  );
}

// --- Dialog on the native element: focus trap, Escape and focus return come with it
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); return () => d.close(); }, []);
  return (
    <dialog ref={ref} aria-labelledby={id} onCancel={(e) => { e.preventDefault(); onClose(); }} onMouseDown={(e) => { if (e.target === ref.current) onClose(); }}>
      <div className="dialog">
        <header><h2 id={id}>{title}</h2><button className="btn icon" aria-label="Close" onClick={onClose}><Icon name="x" /></button></header>
        {children}
      </div>
    </dialog>
  );
}

export function Menu({ label, children }: { label: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: Event) => {
      const d = ref.current;
      if (!d?.open) return;
      if (e instanceof KeyboardEvent) { if (e.key === "Escape") { d.open = false; d.querySelector("summary")?.focus(); } }
      else if (!d.contains(e.target as Node)) d.open = false;
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", close); };
  }, []);
  return (
    <details className="menu" ref={ref}>
      <summary className="btn">{label}</summary>
      <div className="menu-items" onClick={(e) => { if ((e.target as Element).closest("button,a")) ref.current!.open = false; }}>{children}</div>
    </details>
  );
}

export function Segmented<T extends string>({ label, value, options, onChange, disabled }: { label: string; value: T; options: [T, ReactNode][]; onChange: (v: T) => void; disabled?: boolean }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => <button key={v} type="button" disabled={disabled} aria-pressed={v === value} onClick={() => onChange(v)}>{text}</button>)}
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function Loading({ rows = 6 }: { rows?: number }) {
  return <div className="loading" role="status" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <i key={i} />)}</div>;
}
export function Failed({ error, retry }: { error: ApiError; retry?: () => void }) {
  return <div className="empty" role="alert"><Tile tone="bad" icon="alert" /><p>{error.message}</p>{retry && <button className="btn" onClick={retry}>Try again</button>}</div>;
}
export const Empty = ({ children, icon = "search" }: { children: ReactNode; icon?: IconName }) => <div className="empty"><Tile icon={icon} /><p>{children}</p></div>;

export function Copy({ text }: { text: string }) {
  const [done, set] = useState(false);
  return (
    <div className="copy">
      <pre tabIndex={0}>{text}</pre>
      <button className="btn" type="button" onClick={async () => { try { await navigator.clipboard.writeText(text); set(true); setTimeout(() => set(false), 1500); } catch { /* the text stays selectable */ } }}>{done ? "Copied" : "Copy"}</button>
    </div>
  );
}

export const Json = ({ value }: { value: unknown }) => <pre className="json" tabIndex={0}>{JSON.stringify(value, null, 2)}</pre>;

/** Width of an element, kept current. */
export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, set] = useState(0);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const o = new ResizeObserver(([e]) => set(Math.round(e.contentRect.width)));
    o.observe(ref.current);
    set(Math.round(ref.current.getBoundingClientRect().width));
    return () => o.disconnect();
  }, []);
  return [ref, w] as const;
}

// --- Charts
const niceMax = (v: number) => { if (v <= 0) return 1; const p = 10 ** Math.floor(Math.log10(v)); return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((x) => x * p).find((x) => x >= v)!; };
export interface Series { key: string; label: string; color: string; dashed?: boolean }
type Datum = { x: string } & Record<string, number | string>;

/** A smooth line through the points that never overshoots them (monotone cubic). */
export function smooth(p: [number, number][]) {
  if (p.length < 2) return "";
  const slope = p.slice(1).map((q, i) => (q[1] - p[i][1]) / (q[0] - p[i][0] || 1));
  const at = p.map((_, i) => { const l = slope[i - 1], r = slope[i]; return l === undefined ? r : r === undefined ? l : l * r <= 0 ? 0 : (2 * l * r) / (l + r); });
  return p.slice(1).reduce((d, [x, y], i) => { const [x0, y0] = p[i], h = (x - x0) / 3; return `${d}C${x0 + h},${y0 + at[i] * h} ${x - h},${y - at[i + 1] * h} ${x},${y}`; }, `M${p[0][0]},${p[0][1]}`);
}

/** A small trend without axes. */
export function Spark({ values, color = "var(--c1)" }: { values: number[]; color?: string }) {
  const id = useId(), W = 92, H = 34, max = Math.max(1, ...values);
  if (values.length < 2) return <svg className="spark" width={W} height={H} aria-hidden="true" />;
  const line = smooth(values.map((v, i) => [(i / Math.max(1, values.length - 1)) * W, H - 2 - (v / max) * (H - 6)]));
  return <svg className="spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true"><defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop stopColor={color} stopOpacity=".28" /><stop offset="1" stopColor={color} stopOpacity="0" /></linearGradient></defs><path d={`${line}L${W},${H}L0,${H}Z`} fill={`url(#${id})`} /><path d={line} fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" /></svg>;
}

/** Stacked columns or lines with one shared hover readout, and the same numbers as a table for screen readers. */
export function Chart({ kind, title, data, series, fmt, height = 230, every = 1 }: { kind: "columns" | "lines"; title: string; data: Datum[]; series: Series[]; fmt: (n: number) => string; height?: number; every?: number }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const id = useId();
  const L = 70, B = 26, T = 10, h = height;
  const total = (d: Datum) => series.reduce((s, k) => s + Number(d[k.key]), 0);
  const max = niceMax(Math.max(...data.map((d) => (kind === "columns" ? total(d) : Math.max(...series.map((k) => Number(d[k.key])))))));
  const step = Math.max(1, (w - L) / data.length);
  const x = (i: number) => L + step * (i + 0.5);
  const y = (v: number) => T + (h - B - T) * (1 - v / max);
  const bar = Math.min(40, step * 0.56);
  const at = hover === null ? null : data[hover];
  return (
    <figure className="chart" ref={ref}>
      <figcaption>
        {series.map((s) => <span key={s.key}><i className="dot" style={{ background: s.color }} />{s.label}</span>)}
      </figcaption>
      {w > 0 && (
        <svg width={w} height={h} aria-hidden="true" onPointerLeave={() => setHover(null)}
          onPointerMove={(e) => setHover(Math.max(0, Math.min(data.length - 1, Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left - L) / step))))}>
          <defs>{series.map((s, i) => <linearGradient key={s.key} id={`${id}${i}`} x1="0" y1="0" x2="0" y2="1"><stop stopColor={s.color} stopOpacity={kind === "columns" ? 1 : 0.24} /><stop offset="1" stopColor={s.color} stopOpacity={kind === "columns" ? 0.78 : 0} /></linearGradient>)}
            {kind === "columns" && data.map((d, i) => <clipPath key={d.x} id={`${id}c${i}`}><rect x={x(i) - bar / 2} y={y(total(d))} width={bar} height={Math.max(0, y(0) - y(total(d)) + 8)} rx={Math.min(8, bar / 3)} /></clipPath>)}</defs>
          {[0, 0.5, 1].map((t) => <g key={t}><line className="grid-line" x1={L} x2={w} y1={y(max * t)} y2={y(max * t)} /><text x={L - 10} y={y(max * t) + 4} textAnchor="end">{fmt(max * t)}</text></g>)}
          {hover !== null && kind === "columns" && <rect className="hover" x={L + step * hover} y={T} width={step} height={h - B - T} rx={10} />}
          {data.map((d, i) => (i % every === 0 ? <text key={d.x} x={x(i)} y={h - 5} textAnchor="middle">{d.x}</text> : null))}
          {kind === "columns"
            ? data.map((d, i) => { let base = 0; return <g key={d.x} clipPath={`url(#${id}c${i})`}>{series.map((s, k) => { const v = Number(d[s.key]), top = y(base + v), tall = Math.max(0, y(base) - top); base += v; return <rect key={s.key} x={x(i) - bar / 2} y={top} width={bar} height={tall} fill={`url(#${id}${k})`} />; })}</g>; })
            : series.map((s, k) => { const pts = data.map((d, i) => [x(i), y(Number(d[s.key]))] as [number, number]), line = smooth(pts); return <g key={s.key}>{!s.dashed && <path d={`${line}L${x(data.length - 1)},${y(0)}L${x(0)},${y(0)}Z`} fill={`url(#${id}${k})`} />}<path d={line} fill="none" stroke={s.color} strokeWidth={2.5} strokeLinecap="round" strokeDasharray={s.dashed ? "2 7" : undefined} />{hover !== null && <circle className="point" cx={pts[hover][0]} cy={pts[hover][1]} r={5} fill={s.color} />}</g>; })}
        </svg>
      )}
      {at && w > 0 && (
        <div className="tip" style={{ left: Math.max(L, Math.min(w - 190, x(hover!) + (x(hover!) > w / 2 ? -202 : 14))) }}><b>{at.x}{kind === "columns" && series.length > 1 && <span>{fmt(total(at))}</span>}</b>{series.map((s) => <div key={s.key}><i className="dot" style={{ background: s.color }} />{s.label}<span>{fmt(Number(at[s.key]))}</span></div>)}</div>
      )}
      <div className="sr"><table><caption>{title}</caption><thead><tr><th>Period</th>{series.map((s) => <th key={s.key}>{s.label}</th>)}</tr></thead>
        <tbody>{data.map((d) => <tr key={d.x}><th>{d.x}</th>{series.map((s) => <td key={s.key}>{fmt(Number(d[s.key]))}</td>)}</tr>)}</tbody></table></div>
    </figure>
  );
}
