import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ApiError } from "../api";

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
            <span>{toast.text}</span>
            {toast.action && <button onClick={() => { toast.action!.run(); set(null); }}>{toast.action.label}</button>}
            <button aria-label="Dismiss" onClick={() => set(null)}>×</button>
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
        <header><h2 id={id}>{title}</h2><button className="icon" aria-label="Close" onClick={onClose}>×</button></header>
        {children}
      </div>
    </dialog>
  );
}

export function Menu({ label, children }: { label: string; children: ReactNode }) {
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

export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, ReactNode][]; onChange: (v: T) => void }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(([v, text]) => <button key={v} aria-pressed={v === value} onClick={() => onChange(v)}>{text}</button>)}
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
  return <div className="empty" role="alert"><p>{error.message}</p>{retry && <button className="btn" onClick={retry}>Try again</button>}</div>;
}
export const Empty = ({ children }: { children: ReactNode }) => <div className="empty"><p>{children}</p></div>;

export function Copy({ text }: { text: string }) {
  const [done, set] = useState(false);
  return (
    <div className="copy">
      <pre tabIndex={0}>{text}</pre>
      <button className="btn" onClick={async () => { try { await navigator.clipboard.writeText(text); set(true); setTimeout(() => set(false), 1500); } catch { /* the text stays selectable */ } }}>{done ? "Copied" : "Copy"}</button>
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

/** Stacked columns or lines with one shared hover readout, and the same numbers as a table for screen readers. */
export function Chart({ kind, title, data, series, fmt, height = 210, every = 1 }: { kind: "columns" | "lines"; title: string; data: Datum[]; series: Series[]; fmt: (n: number) => string; height?: number; every?: number }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const L = 68, B = 24, T = 10, h = height;
  const total = (d: Datum) => series.reduce((s, k) => s + Number(d[k.key]), 0);
  const max = niceMax(Math.max(...data.map((d) => (kind === "columns" ? total(d) : Math.max(...series.map((k) => Number(d[k.key])))))));
  const step = Math.max(1, (w - L) / data.length);
  const x = (i: number) => L + step * (i + 0.5);
  const y = (v: number) => T + (h - B - T) * (1 - v / max);
  const bar = Math.min(44, step * 0.62);
  const at = hover === null ? null : data[hover];
  return (
    <figure className="chart" ref={ref}>
      <figcaption>
        {series.map((s) => <span key={s.key}><i style={{ background: s.color }} />{s.label}{at && <b>{fmt(Number(at[s.key]))}</b>}</span>)}
        {at && <span className="when">{at.x}{kind === "columns" && series.length > 1 && <b>{fmt(total(at))}</b>}</span>}
      </figcaption>
      {w > 0 && (
        <svg width={w} height={h} aria-hidden="true" onPointerLeave={() => setHover(null)}
          onPointerMove={(e) => setHover(Math.max(0, Math.min(data.length - 1, Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left - L) / step))))}>
          {[0, 0.5, 1].map((t) => <g key={t}><line className="grid" x1={L} x2={w} y1={y(max * t)} y2={y(max * t)} /><text x={L - 8} y={y(max * t) + 4} textAnchor="end">{fmt(max * t)}</text></g>)}
          {hover !== null && <rect className="band" x={L + step * hover} y={T} width={step} height={h - B - T} />}
          {data.map((d, i) => (i % every === 0 ? <text key={d.x} x={x(i)} y={h - 6} textAnchor="middle">{d.x}</text> : null))}
          {kind === "columns"
            ? data.map((d, i) => { let base = 0; return series.map((s) => { const v = Number(d[s.key]); const top = y(base + v), height = Math.max(0, y(base) - top - (base ? 1 : 0)); base += v; return <rect key={s.key + d.x} x={x(i) - bar / 2} y={top} width={bar} height={height} fill={s.color} />; }); })
            : series.map((s) => <polyline key={s.key} points={data.map((d, i) => `${x(i)},${y(Number(d[s.key]))}`).join(" ")} fill="none" stroke={s.color} strokeWidth={2} strokeDasharray={s.dashed ? "4 4" : undefined} />)}
        </svg>
      )}
      <table className="sr"><caption>{title}</caption><thead><tr><th>Period</th>{series.map((s) => <th key={s.key}>{s.label}</th>)}</tr></thead>
        <tbody>{data.map((d) => <tr key={d.x}><th>{d.x}</th>{series.map((s) => <td key={s.key}>{fmt(Number(d[s.key]))}</td>)}</tr>)}</tbody></table>
    </figure>
  );
}
