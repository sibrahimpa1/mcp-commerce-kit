import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { FEATURE, PLAN, ago, api, aud, day, int, plural, stamp, useApi, ApiError, type Access, type Detail, type Feature, type ListRow, type Meta, type PlanId, type Source, type Line } from "../api";
import { Dialog, Empty, Failed, Field, Loading, Menu, useToast } from "../components/ui";
import { Track, ruleText } from "./Track";

type Filter = "attention" | "all" | "active" | "trialing" | "past_due" | "canceled" | "free";
interface ListRes { counts: Record<string, number>; rows: ListRow[]; more: boolean }

const REASON: Record<string, (r: ListRow) => string> = {
  token_reuse: () => "Old token reused, session ended",
  past_due: (r) => `Overdue, access ends ${ago(r.at!)}`,
  trial_ending: (r) => `Trial ends ${ago(r.at!)}`,
  declined: () => "Card will be declined",
  canceling: (r) => `Cancels ${day(r.at!)}`,
  near_cap: (r) => `${int(r.used!)} of ${int(r.included)} calls`,
};

export default function Accounts({ id, meta }: { id?: string; meta: Meta }) {
  const [filter, setFilter] = useState<Filter>("attention");
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [pages, setPages] = useState(1);
  const [extra, setExtra] = useState<ListRow[]>([]);
  const [more, setMore] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const toast = useToast();
  useEffect(() => { const t = setTimeout(() => setQ(text.trim()), 180); return () => clearTimeout(t); }, [text]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => { if (e.key === "/" && !(e.target as Element).closest("input,textarea,select,dialog")) { e.preventDefault(); search.current?.focus(); } };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);
  const path = `/api/console/accounts?filter=${filter}&q=${encodeURIComponent(q)}`;
  const list = useApi<ListRes>(path);
  useEffect(() => { setPages(1); setExtra([]); }, [path]);
  useEffect(() => { if (list.data) setMore(list.data.more); }, [list.data]);
  const rows = [...(list.data?.rows ?? []), ...extra];
  const loadMore = async () => {
    try {
      const r = await api<ListRes>(`${path}&offset=${pages * 60}`);
      setExtra((x) => [...x, ...r.rows]); setMore(r.more); setPages(pages + 1);
    } catch (e) { toast({ text: (e as Error).message, bad: true }); }
  };
  const wide = window.matchMedia("(min-width: 861px)").matches;
  const shown = id ?? (wide ? rows[0]?.id : undefined);
  const c = list.data?.counts ?? {};
  const options: [Filter, string][] = [["attention", "Needs attention"], ["all", "All"], ["active", "Active"], ["trialing", "Trial"], ["past_due", "Overdue"], ["canceled", "Cancelled"], ["free", "Free"]];

  return (
    <div className={`split tray ${id ? "has-detail" : ""}`}>
      <section className="list" aria-label="Accounts">
        <div className="list-head">
          <h1>Accounts</h1>
          <input ref={search} type="search" placeholder="Search" aria-label="Search accounts" aria-keyshortcuts="/" value={text} onChange={(e) => setText(e.target.value)} />
          <select aria-label="Show" value={filter} disabled={!!q} onChange={(e) => setFilter(e.target.value as Filter)}>
            {options.map(([v, t]) => <option key={v} value={v}>{t}{c[v] !== undefined ? ` (${int(c[v])})` : ""}</option>)}
          </select>
        </div>
        {list.error && !list.data ? <Failed error={list.error} retry={list.reload} /> : !list.data ? <Loading rows={10} /> : rows.length === 0 ? <Empty>{q ? `No account matches "${q}".` : "Nothing here."}</Empty> : (
          <ul className="rows">
            {rows.map((r) => (
              <li key={r.id}>
                <a href={`#accounts/${r.id}`} aria-current={r.id === shown ? "true" : undefined}>
                  <b>{r.name}</b><span className="right">{r.status === "trialing" ? "Trial" : r.status === "canceled" ? "Cancelled" : PLAN[r.plan]}</span>
                  <span className={r.reason === "past_due" || r.reason === "token_reuse" ? "bad" : ""}>{r.reason ? REASON[r.reason](r) : r.email}</span>
                </a>
              </li>
            ))}
            {more && <li><button className="btn wide" onClick={loadMore}>Show more</button></li>}
          </ul>
        )}
      </section>
      <section className="detail" aria-label="Account">
        {shown ? <Account key={shown} id={shown} meta={meta} onChange={list.reload} /> : list.data && <Empty>Pick an account.</Empty>}
      </section>
    </div>
  );
}

const sourceText = (s: Source) =>
  s.from === "plan" ? PLAN[s.plan] : s.from === "none" ? `Needs ${PLAN[s.needs]}` : `${s.reason}${s.until ? `, until ${day(s.until)}` : ""}`;
const BASIS: Record<Access["basis"], string> = { free: "", trial: "Trial", paid: "Paid", grace: "Grace period", comp: "At no charge" };

function headline(d: Detail): { text: string; bad?: boolean } {
  const a = d.account;
  if (a.status === "past_due") return { text: `Payment overdue. Access ends ${a.grace_ends_at ? day(a.grace_ends_at) : "soon"}.`, bad: true };
  if (a.status === "trialing") return { text: `Pro trial, ends ${day(a.trial_ends_at!)}` };
  if (a.status === "active") {
    if (a.cancel_at_period_end) return { text: `${PLAN[a.plan]}, cancels ${day(d.usage.end)}` };
    if (a.pending_plan) return { text: `${PLAN[a.plan]}, moves to ${PLAN[a.pending_plan]} on ${day(d.usage.end)}` };
    return { text: `${PLAN[a.plan]}, renews ${day(d.usage.end)}` };
  }
  return { text: a.status === "canceled" ? "Cancelled, on Free" : "Free" };
}

function Account({ id, meta, onChange }: { id: string; meta: Meta; onChange: () => void }) {
  const base = `/api/console/accounts/${id}`;
  const { data: d, error, reload, setData } = useApi<Detail>(base);
  const [at, setAt] = useState<number | null>(null);
  const [open, setOpen] = useState<"plan" | "rule" | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  /** Send a change, show the result, offer the undo the server says is possible. */
  const act = useCallback(async (path: string, body: object, done: string, method = "POST"): Promise<boolean> => {
    if (!d) return false;
    setBusy(true);
    try {
      const next = await api<Detail>(`${base}${path}`, { version: d.account.version, ...body }, method);
      setData(next); setAt(null); onChange();
      const undo = next.activity.find((e) => e.undo)?.undo;
      const undoable = undo && path !== "/undo" && !path.includes("clock") && !path.includes("grants");
      toast({ text: done, ...(undoable ? { action: { label: "Undo", run: async () => {
        try { setData(await api<Detail>(`${base}/undo`, { auditId: undo })); onChange(); toast({ text: "Undone" }); } catch (e) { toast({ text: (e as Error).message, bad: true }); }
      } } } : {}) });
      return true;
    } catch (e) {
      toast({ text: (e as Error).message, bad: true });
      if (e instanceof ApiError && e.status === 409) reload();
      return false;
    } finally { setBusy(false); }
  }, [d, base, setData, onChange, toast, reload]);

  if (error && !d) return <><Back /><Failed error={error} retry={reload} /></>;
  if (!d) return <Loading rows={12} />;
  const a = d.account, now = Date.parse(a.now), when = at === null ? now : Math.max(now, at);
  const seg = d.forecast.filter((s) => Date.parse(s.from) <= when).at(-1) ?? d.forecast[0];
  const moved = when > now;
  const demo = meta.billing === "demo";
  const running = a.status === "active" && a.plan !== "free";
  const h = headline(d);
  const creditsLeft = seg.access.credits.reduce((n, c) => n + c.left, 0);
  // A plan that ends early starts a new window, so the count so far no longer applies.
  const used = seg.periodStart === d.usage.start && when < Date.parse(d.usage.end) ? d.usage.used : null;
  const active = d.grants.filter((g) => !g.revoked_at);

  return (
    <article className="account">
      <Back />
      <header className="account-head">
        <div>
          <h2>{a.business_name ?? a.email}</h2>
          <p className={h.bad ? "bad" : ""}>{h.text}</p>
          <p className="sub">{a.business_name && <span>{a.email}</span>}<span>{a.region}</span>{d.partner && <span>via {d.partner.name}</span>}{a.balance_cents > 0 && <span>{aud(a.balance_cents)} credit</span>}{a.card === "declined" && a.status !== "past_due" && <span>Card declines</span>}</p>
        </div>
        <div className="actions">
          {demo && moved && <button className="btn primary" disabled={busy} onClick={() => act("/clock", { to: new Date(when).toISOString() }, `Clock moved to ${day(when)}`)}>Run to {day(when)}</button>}
          {demo && (a.status === "past_due"
            ? <button className={`btn ${moved ? "" : "primary"}`} disabled={busy} onClick={() => act("/card", { card: "ok" }, "Overdue invoice paid")}>Collect payment</button>
            : <button className={`btn ${moved ? "" : "primary"}`} disabled={busy} onClick={() => setOpen("plan")}>Change plan</button>)}
          <button className={`btn ${demo || moved ? "" : "primary"}`} disabled={busy} onClick={() => setOpen("rule")}>Add exception</button>
          <Menu label="More">
            {(a.status === "trialing" || a.status === "past_due") && <button onClick={() => act("/extend", { days: 7 }, "7 days added")}>Give 7 more days</button>}
            {demo && a.card === "declined" && a.status !== "past_due" && <button onClick={() => act("/card", { card: "ok" }, "Card accepted")}>Accept the card</button>}
            {demo && a.card === "ok" && running && <button onClick={() => act("/card", { card: "declined" }, "The next charge will be declined")}>Decline the next charge</button>}
            {demo && running && <button onClick={() => act("/cancel", { cancel: !a.cancel_at_period_end }, a.cancel_at_period_end ? "Subscription kept" : `Cancels ${day(d.usage.end)}`)}>{a.cancel_at_period_end ? "Keep subscription" : "Cancel at period end"}</button>}
            <a href={`#requests/account:${id}`}>Show requests</a>
            {active.length > 0 && <button onClick={() => act("/grants/revoke", {}, `${plural(active.length, "session")} ended`)}>End all sessions</button>}
          </Menu>
        </div>
      </header>

      {a.test_clock && (
        <div className="clock"><span>Test clock: {day(a.test_clock)}. Nothing here reaches revenue or the meter.</span><button className="btn" disabled={busy} onClick={() => act("/clock", {}, "Back to today", "DELETE")}>Reset</button></div>
      )}

      <Track d={d} at={when} onMove={(t) => setAt(t <= now ? null : t)} />

      <div className="cols">
        <section>
          <div className="section-head"><h3>Access {moved ? `on ${day(when)}` : "now"}</h3>{moved && <button className="link" onClick={() => setAt(null)}>Back to now</button>}</div>
          <table className="plain access">
            <tbody>
              <tr><th scope="row">Plan</th><td>{PLAN[seg.access.plan]}</td><td>{BASIS[seg.access.basis]}</td></tr>
              <tr><th scope="row">Calls</th><td className="num">{used === null ? int(seg.access.included) : `${int(used)} / ${int(seg.access.included)}`}</td><td>{creditsLeft ? `${int(creditsLeft)} extra` : seg.access.hardCap ? "Stops at the limit" : `Then ${meta.plans.find((p) => p.id === seg.access.billedPlan)?.overageCentsPerCall}c each`}</td></tr>
              {(Object.keys(FEATURE) as Feature[]).map((f) => {
                const v = seg.access.features[f], was = d.access.features[f].allowed;
                return <tr key={f} className={moved && was !== v.allowed ? "changed" : ""}><th scope="row">{FEATURE[f]}</th><td className={v.allowed ? "yes" : "no"}>{v.allowed ? "Yes" : "No"}</td><td>{sourceText(v.source)}</td></tr>;
              })}
            </tbody>
          </table>
        </section>
        <section>
          <div className="section-head"><h3>Coming up</h3></div>
          {d.steps.length === 0 ? <p className="none">Nothing in the next 60 days.</p> : (
            <ol className="steps">
              {d.steps.map((s, i) => {
                const t = Date.parse(s.at);
                return <li key={i} className={moved && t <= when ? "past" : ""}><button onClick={() => setAt(Math.min(t + 3600_000, Date.parse(d.forecast.at(-1)!.to)))}><span className="num">{day(s.at)}</span><span>{s.detail}</span><span className="num">{s.invoice ? aud(s.invoice.totalCents) : ""}</span></button></li>;
              })}
            </ol>
          )}
          {d.rules.filter((r) => !r.revoked_at).length > 0 && (
            <>
              <div className="section-head"><h3>Exceptions</h3></div>
              <ul className="plain-list">
                {d.rules.filter((r) => !r.revoked_at).map((r) => {
                  const over = !!r.ends_at && Date.parse(r.ends_at) <= now;
                  return <li key={r.id}><div><b>{ruleText(r)}</b><span>{r.reason}{r.ends_at ? `, ${over ? "ended" : "until"} ${day(r.ends_at)}` : ""}</span></div>{!over && <button className="link" disabled={busy} onClick={() => act(`/rules/${r.id}/end`, {}, "Exception ended")}>End</button>}</li>;
                })}
              </ul>
            </>
          )}
        </section>
      </div>

      <div className="cols">
        <section>
          <div className="section-head"><h3>Invoices</h3></div>
          {d.invoices.length === 0 ? <p className="none">None yet.</p> : (
            <table className="plain"><thead className="sr"><tr><th>Date</th><th>Lines</th><th>Status</th><th>Total</th></tr></thead><tbody>
              {d.invoices.slice(0, 8).map((i) => <tr key={i.id} className={i.status === "void" ? "void" : ""}><td className="num nowrap">{day(i.created_at)}</td><td>{i.lines.map((l) => l.label).join(", ")}</td><td className={i.status === "open" ? "bad" : "dim"}>{{ paid: "Paid", open: "Unpaid", void: "Void" }[i.status]}</td><td className="num right">{aud(i.total_cents)}</td></tr>)}
            </tbody></table>
          )}
        </section>
        <section>
          <div className="section-head"><h3>Sessions</h3></div>
          {d.grants.length === 0 ? <p className="none">No client is connected.</p> : (
            <ul className="plain-list">
              {d.grants.map((g) => {
                const reused = g.revoke_reason?.endsWith("reused");
                return (
                  <li key={g.id}>
                    <div><b>{g.client}</b><span className={reused ? "bad" : ""}>{g.revoked_at ? `${reused ? "Old token used again, stopped" : "Ended"} ${ago(g.revoked_at)}` : `${g.scope === "wattle:read" ? "Read only" : "All tools"}, used ${ago(g.last_used_at ?? g.created_at)}`}</span></div>
                    {!g.revoked_at && <button className="link" disabled={busy} onClick={() => act("/grants/revoke", { grantId: g.id }, `${g.client} session ended`)}>End</button>}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <section>
        <div className="section-head"><h3>Activity</h3></div>
        <table className="plain activity"><thead className="sr"><tr><th>Time</th><th>What</th><th>By</th><th>Action</th></tr></thead><tbody>
          {d.activity.slice(0, 20).map((e, i) => (
            <tr key={i} className={e.undone ? "void" : ""}>
              <td className="num nowrap dim">{stamp(e.at)}</td><td>{e.text}</td><td className="dim">{{ console: "Console", customer: "Customer", stripe: "Stripe", system: "Billing" }[e.by] ?? e.by}</td>
              <td className="right">{e.undone ? "Undone" : e.undo ? <button className="link" disabled={busy} onClick={() => act("/undo", { auditId: e.undo }, "Undone")}>Undo</button> : e.delivery ? <a href={`#webhooks/${e.delivery}`}>Open</a> : null}</td>
            </tr>
          ))}
        </tbody></table>
      </section>

      {open === "plan" && <PlanDialog d={d} meta={meta} base={base} onClose={() => setOpen(null)} onSubmit={async (plan, done) => { if (await act("/plan", { plan }, done)) setOpen(null); }} busy={busy} />}
      {open === "rule" && <RuleDialog onClose={() => setOpen(null)} busy={busy} onSubmit={async (body) => { if (await act("/rules", body, "Exception added")) setOpen(null); }} />}
    </article>
  );
}

const Back = () => <a className="back" href="#accounts">Accounts</a>;

function PlanDialog({ d, meta, base, onClose, onSubmit, busy }: { d: Detail; meta: Meta; base: string; onClose: () => void; onSubmit: (p: PlanId, done: string) => void; busy: boolean }) {
  const a = d.account, running = a.status === "active" && a.plan !== "free";
  const [plan, setPlan] = useState<PlanId>(running && a.plan === "pro" ? "business" : "pro");
  const [p, setP] = useState<{ when: string; effectiveAt: string; lines: Line[]; dueNowCents: number; nextInvoiceCents: number; nextInvoiceAt: string } | null>(null);
  const same = running && a.plan === plan;
  useEffect(() => { let on = true; setP(null); api<NonNullable<typeof p>>(`${base}/plan/preview`, { plan }).then((r) => { if (on) setP(r); }, () => {}); return () => { on = false; }; }, [plan, base]);
  const keep = same && (a.pending_plan || a.cancel_at_period_end);
  return (
    <Dialog title="Change plan" onClose={onClose}>
      <fieldset className="choices"><legend className="sr">Plan</legend>
        {meta.plans.filter((x) => x.id !== "free").map((x) => (
          <label key={x.id}><input type="radio" name="plan" checked={plan === x.id} onChange={() => setPlan(x.id)} /><span><b>{x.name}</b>{same && plan === x.id ? "Current plan" : `${int(x.includedCalls)} calls`}</span><span className="num">{aud(Math.round(x.monthlyCents * d.rate), d.rate === 1 ? 0 : 2)}</span></label>
        ))}
      </fieldset>
      {!p ? <Loading rows={2} /> : !same && (
        <table className="plain"><tbody>
          {p.lines.map((l) => <tr key={l.label}><td>{l.label}</td><td className="num right">{aud(l.cents)}</td></tr>)}
          {p.when === "now" ? <tr className="total"><td>Due now</td><td className="num right">{aud(p.dueNowCents)}</td></tr> : <tr><td>Starts</td><td className="right">{day(p.effectiveAt)}</td></tr>}
          <tr><td>Next invoice, {day(p.nextInvoiceAt)}</td><td className="num right">{aud(p.nextInvoiceCents)}</td></tr>
        </tbody></table>
      )}
      <footer><button className="btn" onClick={onClose}>Close</button><button className="btn primary" disabled={busy || !p || (same && !keep)} onClick={() => onSubmit(plan, p!.when === "now" && !same ? `Now on ${PLAN[plan]}` : same ? `Keeps ${PLAN[plan]}` : `Moves to ${PLAN[plan]} on ${day(p!.effectiveAt)}`)}>{same ? `Keep ${PLAN[plan]}` : p?.when === "period_end" ? "Schedule change" : `Charge ${p ? aud(p.dueNowCents) : ""}`}</button></footer>
    </Dialog>
  );
}

function RuleDialog({ onClose, onSubmit, busy }: { onClose: () => void; onSubmit: (body: object) => void; busy: boolean }) {
  const [kind, setKind] = useState("calls");
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget), days = Number(f.get("days"));
    onSubmit({ kind, reason: f.get("reason"), days: days || null, ...(kind === "calls" ? { amount: Number(f.get("amount")) } : kind === "plan" ? { plan: f.get("plan") } : { feature: f.get("feature") }) });
  };
  return (
    <Dialog title="Add exception" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Type"><select value={kind} onChange={(e) => setKind(e.target.value)}><option value="calls">Extra calls</option><option value="feature">Allow a feature</option><option value="block">Block a feature</option><option value="plan">Plan at no charge</option></select></Field>
        {kind === "calls" ? <Field label="Calls"><input name="amount" type="number" min={1} max={1_000_000} defaultValue={100} required /></Field>
          : kind === "plan" ? <Field label="Plan"><select name="plan"><option value="pro">Pro</option><option value="business">Business</option></select></Field>
          : <Field label="Feature"><select name="feature" defaultValue="abn_bulk">{Object.entries(FEATURE).map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select></Field>}
        <Field label="Lasts"><select name="days" defaultValue="30"><option value="7">7 days</option><option value="14">14 days</option><option value="30">30 days</option><option value="90">90 days</option><option value="0">Until ended</option></select></Field>
        <Field label="Reason"><input name="reason" minLength={3} maxLength={200} required autoComplete="off" /></Field>
        <footer><button type="button" className="btn" onClick={onClose}>Close</button><button className="btn primary" disabled={busy}>Add exception</button></footer>
      </form>
    </Dialog>
  );
}
