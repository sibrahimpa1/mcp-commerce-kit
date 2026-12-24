import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { FEATURE, PLAN, ago, api, aud, day, int, pct, plural, stamp, useApi, ApiError, type Access, type Detail, type Feature, type ListRow, type Meta, type PlanId, type Source, type Line } from "../api";
import { Card, Dialog, Empty, Failed, Field, Head, Icon, Kpi, Loading, Menu, Pill, Segmented, Spark, Tile, initials, useToast, type Tone } from "../components/ui";
import { Track, ruleText } from "./Track";

type Filter = "attention" | "all" | "active" | "trialing" | "past_due" | "canceled" | "free";
interface ListRes { counts: Record<string, number>; rows: ListRow[]; more: boolean }

const REASON: Record<string, (r: ListRow) => string> = {
  token_reuse: () => "Old token reused, session ended",
  past_due: (r) => `Overdue, access ends ${ago(r.at!)}`,
  trial_ending: (r) => `Trial ends ${ago(r.at!)}`,
  declined: () => "Card will be declined",
  canceling: (r) => `Cancels ${day(r.at!)}`,
  limit_reached: (r) => `Calls stopped until ${day(r.at!)}`,
  near_limit: () => "Close to its spend limit",
  near_cap: (r) => `${int(r.used!)} of ${int(r.included)} calls`,
};

const toneOf = (r: ListRow): Tone => (r.reason === "past_due" || r.reason === "token_reuse" || r.reason === "limit_reached" ? "bad" : r.reason ? "warn" : "");

/** How the business is doing, from the same figures as the growth page. */
function Overview({ counts }: { counts: Record<string, number> }) {
  const o = useApi<{ mrrCents: number; payingAccounts: number; trialingAccounts: number; trialToPaid: number }>("/api/gtm/overview", 30_000).data;
  const months = useApi<{ months: { pro: number; business: number; paying: number }[] }>("/api/gtm/revenue").data?.months ?? [];
  return (
    <div className="grid g4 overview">
      <Kpi label="Monthly revenue" color="var(--business)" value={o ? aud(o.mrrCents, 0) : "–"}><Spark values={months.map((m) => m.pro + m.business)} /></Kpi>
      <Kpi label="Paying" color="var(--c2)" value={o ? int(o.payingAccounts) : "–"}><Spark values={months.map((m) => m.paying)} color="var(--c2)" /></Kpi>
      <Kpi label="In trial" color="var(--trial)" value={o ? int(o.trialingAccounts) : "–"}>{o && <Pill tone="accent">{pct(o.trialToPaid)} go on to pay</Pill>}</Kpi>
      <Kpi label="Overdue" color="var(--due)" value={counts.past_due === undefined ? "–" : int(counts.past_due)}>{!!counts.past_due && <Pill tone="bad">Losing access</Pill>}</Kpi>
    </div>
  );
}

export default function Accounts({ id, meta, onCount }: { id?: string; meta: Meta; onCount: (n: number) => void }) {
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
  useEffect(() => { if (c.attention !== undefined) onCount(c.attention); }, [c.attention, onCount]);
  const options: [Filter, string][] = [["attention", "Needs attention"], ["all", "All"], ["active", "Active"], ["trialing", "Trial"], ["past_due", "Overdue"], ["canceled", "Cancelled"], ["free", "Free"]];

  return (
    <div className={`page accounts ${id ? "has-detail" : ""}`}>
      <Head title="Accounts" sub={c.attention === undefined ? undefined : c.attention ? `${plural(c.attention, "account")} to look at` : "Nothing needs you"}>
        <div className="search"><Icon name="search" /><input ref={search} type="search" placeholder="Name or email" aria-label="Search accounts" aria-keyshortcuts="/" value={text} onChange={(e) => setText(e.target.value)} /></div>
      </Head>
      <Overview counts={c} />
      <div className="filters"><Segmented label="Show" value={filter} disabled={!!q} onChange={setFilter} options={options.map(([v, t]) => [v, <>{t}{c[v] !== undefined && <small>{int(c[v])}</small>}</>])} /></div>
      <div className="split">
        <section className="card flush list-card" aria-label="Accounts">
          {list.error && !list.data ? <Failed error={list.error} retry={list.reload} /> : !list.data ? <Loading rows={12} /> : rows.length === 0 ? <Empty>{q ? `No account matches "${q}".` : "Nothing here."}</Empty> : (
            <ul className="rows">
              {rows.map((r) => (
                <li key={r.id}>
                  <a href={`#accounts/${r.id}`} aria-current={r.id === shown ? "true" : undefined}>
                    <span className="avatar" aria-hidden="true">{initials(r.name)}</span>
                    <span className="t"><span className="line"><b>{r.name}</b><span className="muted small">{r.status === "trialing" ? "Trial" : r.status === "canceled" ? "Cancelled" : PLAN[r.plan]}</span></span>{r.reason ? <Pill tone={toneOf(r)}>{REASON[r.reason](r)}</Pill> : <span className="muted small">{r.email}</span>}</span>
                  </a>
                </li>
              ))}
              {more && <li className="more"><button className="btn wide" onClick={loadMore}>Show more</button></li>}
            </ul>
          )}
        </section>
        <section className="detail" aria-label="Account">
          {shown ? <Account key={shown} id={shown} meta={meta} onChange={list.reload} /> : <div className="card">{list.data ? <Empty icon="accounts">Pick an account.</Empty> : <Loading rows={12} />}</div>}
        </section>
      </div>
    </div>
  );
}

const sourceText = (s: Source) =>
  s.from === "plan" ? PLAN[s.plan] : s.from === "none" ? `Needs ${PLAN[s.needs]}` : `${s.reason}${s.until ? `, until ${day(s.until)}` : ""}`;
const BASIS: Record<Access["basis"], string> = { free: "", trial: "Trial", paid: "Paid", grace: "Grace period", comp: "At no charge" };

function headline(d: Detail): { text: string; tone: Tone } {
  const a = d.account;
  if (a.status === "past_due") return { text: `Payment overdue. Access ends ${a.grace_ends_at ? day(a.grace_ends_at) : "soon"}.`, tone: "bad" };
  if (a.status === "trialing") return { text: `Pro trial, ends ${day(a.trial_ends_at!)}`, tone: "warn" };
  if (a.status === "active") {
    if (a.cancel_at_period_end) return { text: `${PLAN[a.plan]}, cancels ${day(d.usage.end)}`, tone: "warn" };
    if (a.pending_plan) return { text: `${PLAN[a.plan]}, moves to ${PLAN[a.pending_plan]} on ${day(d.usage.end)}`, tone: "warn" };
    return { text: `${PLAN[a.plan]}, renews ${day(d.usage.end)}`, tone: "good" };
  }
  return { text: a.status === "canceled" ? "Cancelled, on Free" : "Free", tone: "" };
}

function Account({ id, meta, onChange }: { id: string; meta: Meta; onChange: () => void }) {
  const base = `/api/console/accounts/${id}`;
  const { data: d, error, reload, setData } = useApi<Detail>(base);
  const [at, setAt] = useState<number | null>(null);
  const [open, setOpen] = useState<"plan" | "rule" | "limit" | null>(null);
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

  if (error && !d) return <div className="card"><Back /><Failed error={error} retry={reload} /></div>;
  if (!d) return <div className="card"><Loading rows={14} /></div>;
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

  const next = d.steps[0];
  const included = seg.access.included;
  const live = d.rules.filter((r) => !r.revoked_at);
  return (
    <article className="account">
      <section className="card main-card">
        <Back />
        <header className="account-head">
          <span className="avatar lg" aria-hidden="true">{initials(a.business_name ?? a.email)}</span>
          <div className="who">
            <h2>{a.business_name ?? a.email}</h2>
            <p className="meta">{a.business_name && <span>{a.email}</span>}<span>{a.region}</span>{d.partner && <span>via {d.partner.name}</span>}{a.balance_cents > 0 && <span>{aud(a.balance_cents)} credit</span>}</p>
          </div>
          <div className="actions">
            {demo && (a.status === "past_due"
              ? <button className="btn primary" disabled={busy} onClick={() => act("/card", { card: "ok" }, "Overdue invoice paid")}>Collect payment</button>
              : <button className="btn primary" disabled={busy} onClick={() => setOpen("plan")}>Change plan</button>)}
            <button className={`btn ${demo ? "" : "primary"}`} disabled={busy} onClick={() => setOpen("rule")}>Add exception</button>
            <Menu label={<><span className="sr">More</span><Icon name="more" /></>}>
              {(a.status === "trialing" || a.status === "past_due") && <button onClick={() => act("/extend", { days: 7 }, "7 days added")}><Icon name="calendar" />Give 7 more days</button>}
              {demo && a.card === "declined" && a.status !== "past_due" && <button onClick={() => act("/card", { card: "ok" }, "Card accepted")}><Icon name="card" />Accept the card</button>}
              {demo && a.card === "ok" && running && <button onClick={() => act("/card", { card: "declined" }, "The next charge will be declined")}><Icon name="card" />Decline the next charge</button>}
              {demo && running && <button onClick={() => act("/cancel", { cancel: !a.cancel_at_period_end }, a.cancel_at_period_end ? "Subscription kept" : `Cancels ${day(d.usage.end)}`)}><Icon name={a.cancel_at_period_end ? "check" : "ban"} />{a.cancel_at_period_end ? "Keep subscription" : "Cancel at period end"}</button>}
              <a href={`#requests/account:${id}`}><Icon name="requests" />Show requests</a>
              {active.length > 0 && <button onClick={() => act("/grants/revoke", {}, `${plural(active.length, "session")} ended`)}><Icon name="signout" />End all sessions</button>}
            </Menu>
          </div>
        </header>
        <div className="pills"><Pill tone={h.tone} icon={h.tone === "bad" ? "alert" : undefined}>{h.text}</Pill>{a.card === "declined" && a.status !== "past_due" && <Pill tone="warn" icon="card">Card declines</Pill>}{a.test_clock && <><Pill tone="accent" icon="clock">Test clock: {day(a.test_clock)}</Pill><button className="btn sm" disabled={busy} onClick={() => act("/clock", {}, "Back to today", "DELETE")}><Icon name="reset" />Reset</button></>}</div>
        <Track d={d} at={when} onMove={(t) => setAt(t <= now ? null : t)} />
      </section>

      <div className="grid g2 top">
        <div className="grid">
        <Card title={`Access ${moved ? `on ${day(when)}` : "now"}`} icon="shield" className="mid" flush end={<Pill tone="accent">{PLAN[seg.access.plan]}</Pill>}>
          <div className="allowance">
            <div><b className="num">{used === null ? int(included) : `${int(used)} / ${int(included)}`}</b><span className="muted">{creditsLeft ? `${int(creditsLeft)} extra` : seg.access.hardCap ? "Stops at the limit" : `Then ${meta.plans.find((p) => p.id === seg.access.billedPlan)?.overageCentsPerCall}c each`}</span></div>
            <div className={`bar ${used !== null && used > included ? "over" : ""}`}><i style={{ width: `${Math.min(100, ((used ?? 0) / (included || 1)) * 100)}%` }} /></div>
          </div>
          <table className="access"><caption className="sr">Features</caption>
            <tbody>
              {(Object.keys(FEATURE) as Feature[]).map((f) => {
                const v = seg.access.features[f], was = d.access.features[f].allowed;
                return <tr key={f} className={moved && was !== v.allowed ? "changed" : ""}><th scope="row"><div><span className={`tick ${v.allowed ? "yes" : ""}`}><Icon name={v.allowed ? "check" : "x"} /><span className="sr">{v.allowed ? "Yes" : "No"}</span></span>{FEATURE[f]}</div></th><td>{sourceText(v.source)}</td></tr>;
              })}
            </tbody>
          </table>
        </Card>
        <Card title="Invoices" icon="receipt" className="after" flush>
          {d.invoices.length === 0 ? <Empty icon="receipt">No invoices yet.</Empty> : (
            <ul className="list">
              {d.invoices.slice(0, 8).map((i) => <li key={i.id} className={i.status === "void" ? "void" : ""}><div className="t"><b>{i.lines.map((l) => l.label).join(", ")}</b><span className="num">{day(i.created_at)}</span></div><div className="right"><b className="num">{aud(i.total_cents)}</b><br /><Pill tone={i.status === "open" ? "bad" : i.status === "paid" ? "good" : ""}>{{ paid: "Paid", open: "Unpaid", void: "Void" }[i.status]}</Pill></div></li>)}
            </ul>
          )}
        </Card>
        </div>
        <div className="grid">
          <section className="card hero next">
            {moved ? (
              <><Pill icon="clock">{day(when)}</Pill><p className="big">{PLAN[seg.access.plan]}</p><p className="muted">{[BASIS[seg.access.basis], `${int(included)} calls`].filter(Boolean).join(", ")}</p>
                <div className="actions">{demo && <button className="btn" disabled={busy} onClick={() => act("/clock", { to: new Date(when).toISOString() }, `Clock moved to ${day(when)}`)}><Icon name="play" />Run to {day(when)}</button>}<button className="btn ghost" onClick={() => setAt(null)}>Back to now</button></div></>
            ) : next ? (
              <><Pill icon="calendar">Next, {day(next.at)}</Pill><p className="big">{next.detail}</p>{next.invoice && <p className="muted num">{aud(next.invoice.totalCents)}</p>}
                <div className="actions"><button className="btn" onClick={() => setAt(Math.min(Date.parse(next.at) + 3600_000, Date.parse(d.forecast.at(-1)!.to)))}>See {day(next.at)}<Icon name="right" /></button></div></>
            ) : <><Pill icon="calendar">Next 60 days</Pill><p className="big">Nothing due</p><p className="muted">{`${int(included)} calls a month`}</p></>}
          </section>
          {d.steps.length > 1 && (
            <Card title="Coming up" icon="calendar" flush>
              <ol className="steps">
                {d.steps.map((s, i) => {
                  const t = Date.parse(s.at);
                  return <li key={i} className={moved && t <= when ? "past" : ""}><button onClick={() => setAt(Math.min(t + 3600_000, Date.parse(d.forecast.at(-1)!.to)))}><span className="date num">{day(s.at)}</span><span>{s.detail}</span><span className="num">{s.invoice ? aud(s.invoice.totalCents) : ""}</span></button></li>;
                })}
              </ol>
            </Card>
          )}
          {d.spend && !moved && <Spend spend={d.spend} end={d.usage.end} busy={busy} onEdit={() => setOpen("limit")} />}
          {live.length > 0 && (
            <Card title="Exceptions" icon="gift" flush>
              <ul className="list">
                {live.map((r) => {
                  const over = !!r.ends_at && Date.parse(r.ends_at) <= now;
                  return <li key={r.id}><div className="t"><b>{ruleText(r)}</b><span>{r.reason}{r.ends_at ? `, ${over ? "ended" : "until"} ${day(r.ends_at)}` : ""}</span></div>{!over && <button className="btn sm" disabled={busy} onClick={() => act(`/rules/${r.id}/end`, {}, "Exception ended")}>End</button>}</li>;
                })}
              </ul>
            </Card>
          )}
        <Card title="Sessions" icon="plug" className="last" flush>
          {d.grants.length === 0 ? <Empty icon="plug">No client is connected.</Empty> : (
            <ul className="list sessions">
              {d.grants.map((g) => {
                const reused = g.revoke_reason?.endsWith("reused");
                return (
                  <li key={g.id}><Tile tone={reused ? "bad" : g.revoked_at ? "" : "good"} icon={reused ? "alert" : "plug"} />
                    <div className="t"><b>{g.client}</b><span>{g.revoked_at ? `${reused ? "Old token used again, stopped" : "Ended"} ${ago(g.revoked_at)}` : `${g.scope === "wattle:read" ? "Read only" : "All tools"}, used ${ago(g.last_used_at ?? g.created_at)}`}</span></div>
                    {!g.revoked_at && <button className="btn sm" disabled={busy} onClick={() => act("/grants/revoke", { grantId: g.id }, `${g.client} session ended`)}>End</button>}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
        </div>
      </div>

      <Card title="Activity" icon="requests" flush>
        <ul className="list activity">
          {d.activity.slice(0, 20).map((e, i) => (
            <li key={i} className={e.undone ? "void" : ""}>
              <Tile icon={({ console: "user", customer: "accounts", assistant: "assistant", stripe: "webhook", system: "receipt" } as const)[e.by] ?? "requests"} />
              <div className="t"><b>{e.text}</b><span>{{ console: "Console", customer: "Customer", assistant: "Customer's assistant", stripe: "Stripe", system: "Billing" }[e.by] ?? e.by}, <span className="num">{stamp(e.at)}</span></span></div>
              {e.undone ? <Pill>Undone</Pill> : e.undo ? <button className="btn sm" disabled={busy} onClick={() => act("/undo", { auditId: e.undo }, "Undone")}>Undo</button> : e.delivery ? <a className="btn sm" href={`#webhooks/${e.delivery}`}>Open</a> : null}
            </li>
          ))}
        </ul>
      </Card>

      {open === "plan" && <PlanDialog d={d} meta={meta} base={base} onClose={() => setOpen(null)} onSubmit={async (plan, done) => { if (await act("/plan", { plan }, done)) setOpen(null); }} busy={busy} />}
      {open === "limit" && d.spend && <LimitDialog spend={d.spend} perCall={meta.plans.find((p) => p.id === d.access.billedPlan)!.overageCentsPerCall} busy={busy} onClose={() => setOpen(null)} onSubmit={async (cents) => { if (await act("/limit", { cents }, cents === null ? "Spend limit removed" : `Extra calls stop at ${aud(cents)}`)) setOpen(null); }} />}
      {open === "rule" && <RuleDialog onClose={() => setOpen(null)} busy={busy} onSubmit={async (body) => { if (await act("/rules", body, "Exception added")) setOpen(null); }} />}
    </article>
  );
}

/** What extra calls have cost, against the most the customer allows. */
function Spend({ spend: s, end, busy, onEdit }: { spend: NonNullable<Detail["spend"]>; end: string; busy: boolean; onEdit: () => void }) {
  const limit = s.limitCents, share = limit ? Math.min(1, s.spentCents / limit) : s.reached ? 1 : 0;
  const tone = s.reached ? "bad" : limit !== null && share >= 0.8 ? "warn" : "";
  return (
    <Card title="Extra calls" icon="card" className="spend" end={<button className="btn sm" disabled={busy} onClick={onEdit}>{limit === null ? "Set a limit" : "Change limit"}</button>}>
      <div className="sum"><b className="num">{aud(s.spentCents)}</b><span className="muted num">{limit === null ? "No limit" : `of ${aud(limit)}`}</span>{s.reached && <Pill tone="bad">Calls stopped</Pill>}</div>
      {limit !== null && <div className={`bar ${tone}`} role="img" aria-label={`${pct(share)} of the limit`}><i style={{ width: `${share * 100}%` }} /></div>}
      <p className="muted small">{s.reached ? `Calls start again ${day(end)}` : s.reachedAt && limit !== null ? `Reaches the limit ${day(s.reachedAt)} at this pace` : `About ${aud(s.projectedCents)} by ${day(end)} at this pace`}</p>
    </Card>
  );
}

function LimitDialog({ spend, perCall, onClose, onSubmit, busy }: { spend: NonNullable<Detail["spend"]>; perCall: number; onClose: () => void; onSubmit: (cents: number | null) => void; busy: boolean }) {
  const [text, setText] = useState(((spend.limitCents ?? Math.max(1000, Math.ceil(spend.projectedCents / 500) * 500)) / 100).toFixed(2));
  const cents = /^\d{1,5}([.,]\d{1,2})?$/.test(text.trim()) ? Math.round(Number(text.trim().replace(",", ".")) * 100) : null;
  const ok = cents !== null && cents <= 1_000_000;
  const note = !ok ? "From 0 to 10,000" : cents === 0 ? "Calls stop when the allowance is used" : cents <= spend.spentCents ? "Already spent, so extra calls stop now" : `Pays for about ${int(Math.floor(cents / perCall))} extra calls a period`;
  return (
    <Dialog title="Spend limit" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); if (ok) onSubmit(cents); }}>
        <Field label="Most that extra calls may cost, A$" hint={note}><input inputMode="decimal" autoComplete="off" value={text} aria-invalid={!ok} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.target.select()} /></Field>
        <div className="presets" role="group" aria-label="Amounts">{[0, 500, 1000, 2500, 5000].map((c) => <button key={c} type="button" className="btn sm" aria-pressed={cents === c} onClick={() => setText((c / 100).toFixed(2))}>{aud(c, 0)}</button>)}</div>
        <footer>{spend.limitCents !== null && <button type="button" className="btn first" disabled={busy} onClick={() => onSubmit(null)}>Remove limit</button>}<button type="button" className="btn" onClick={onClose}>Close</button><button className="btn primary" disabled={busy || !ok || cents === spend.limitCents}>Save limit</button></footer>
      </form>
    </Dialog>
  );
}

const Back = () => <a className="back" href="#accounts"><Icon name="back" />Accounts</a>;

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
        <table className="bill"><tbody>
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
