import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { FEATURE, PLAN, ago, api, aud, day, int, plural, stamp, time, useApi, type Decision, type Delivery, type DeliveryDetail, type ListRow, type Meta, type Outcome, type RequestDetail, type RequestRow } from "../api";
import { Card, Dialog, Empty, Failed, Field, Head, Icon, Json, Loading, Pill, Segmented, Tile, go, useToast } from "../components/ui";
import type { IconName } from "../icons";
import { ruleText } from "./Track";

const OUTCOME: Record<Outcome, string> = { ok: "Served", gated: "Needs a plan", quota: "Out of calls", budget: "Spend limit", error: "Failed", denied: "Not signed in" };
const DELIVERY: Record<string, string> = { applied: "Applied", duplicate: "Duplicate", ignored: "Ignored", stale: "Out of date", unmatched: "No account", rejected: "Bad signature", failed: "Failed" };
const mark = (o: string) => (o === "ok" || o === "applied" ? "good" : ["error", "failed", "rejected", "denied"].includes(o) ? "bad" : "warn");
const SIGN: Record<string, IconName> = { good: "check", bad: "x", warn: "alert" };
const ms = (n: number) => `${n < 10 ? n.toFixed(1) : Math.round(n)} ms`;

/** Poll for rows newer than the newest one shown. */
function useFeed<T extends { id: number }>(path: string, live: boolean) {
  const [rows, setRows] = useState<T[]>();
  const [end, setEnd] = useState(false);
  const first = useApi<{ rows: T[]; counts?: { outcome: string; n: number }[]; tools?: string[] }>(path);
  useEffect(() => { if (first.data && first.fresh) { setRows(first.data.rows); setEnd(first.data.rows.length < 100); } }, [first.data, first.fresh]);
  const top = rows?.[0]?.id ?? 0;
  const sep = path.includes("?") ? "&" : "?";
  const poll = useMemo(() => async () => {
    if (!first.fresh) return;
    const r = await api<{ rows: T[] }>(`${path}${sep}after=${top}`).catch(() => null);
    if (r?.rows.length) setRows((x) => [...r.rows.filter((n) => !x?.some((o) => o.id === n.id)), ...(x ?? [])].slice(0, 500));
  }, [path, sep, top, first.fresh]);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { if (!document.hidden) void poll(); }, 2000);
    return () => clearInterval(t);
  }, [live, poll]);
  const toast = useToast();
  const older = async () => {
    try {
      const r = await api<{ rows: T[] }>(`${path}${sep}before=${rows!.at(-1)!.id}`);
      // A double click asks twice for the same page.
      setRows((x) => [...(x ?? []), ...r.rows.filter((n) => !x?.some((o) => o.id === n.id))]); setEnd(r.rows.length < 100);
    } catch (e) { toast({ text: (e as Error).message, bad: true }); }
  };
  return { rows: first.fresh ? rows : undefined, error: first.error, counts: first.data?.counts, tools: first.data?.tools, reload: first.reload, poll, older, end };
}

export default function Requests({ view, id, meta }: { view: "requests" | "webhooks"; id?: string; meta: Meta }) {
  const account = id?.startsWith("account:") ? id.slice(8) : undefined;
  const picked = account ? undefined : id;
  const [scope, setScope] = useState<string | undefined>(account);
  // Opening a request keeps the account filter; the plain address clears it.
  useEffect(() => { if (account || !id) setScope(account); }, [account, id]);
  const [live, setLive] = useState(true);
  const [compose, setCompose] = useState(false);
  const pokes = useRef<() => void>(() => {});
  // With room for both, start with something open: a refused call says the most.
  const [first, setFirst] = useState<{ view: string; id: string }>();
  const wide = window.matchMedia("(min-width: 861px)").matches;
  const shown = picked ?? (wide && first?.view === view ? first.id : undefined);
  const onRows = useCallback((rows: { id: number; outcome: string }[]) => setFirst((f) => (f?.view === view ? f : { view, id: String((rows.find((r) => ["gated", "quota", "budget", "failed"].includes(r.outcome)) ?? rows[0]).id) })), [view]);
  return (
    <div className={`page requests ${picked ? "has-detail" : ""}`}>
      <Head title="Requests" sub={view === "requests" ? "Every call and why it was served or refused" : "Every billing event and what it changed"}>
        <Segmented label="Show" value={view} options={[["requests", "Calls"], ["webhooks", "Webhooks"]]} onChange={(v) => go(v)} />
        <label className="live"><input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />Live</label>
        {meta.billing === "demo" && <button className="btn primary" onClick={() => setCompose(true)}><Icon name="play" />{view === "requests" ? "Test call" : "Test event"}</button>}
      </Head>
      {view === "requests" ? <Calls live={live} picked={shown} scope={scope} clear={() => { setScope(undefined); go("requests"); }} pokes={pokes} onRows={onRows}>{shown ? <Call key={shown} id={shown} meta={meta} back={scope ? `#requests/account:${scope}` : "#requests"} /> : <div className="card"><Empty icon="requests">Pick a call.</Empty></div>}</Calls>
        : <Deliveries live={live} picked={shown} pokes={pokes} onRows={onRows}>{shown ? <DeliveryView key={shown} id={shown} onReplay={() => pokes.current()} /> : <div className="card"><Empty icon="webhook">Pick a delivery.</Empty></div>}</Deliveries>}
      {compose && (view === "requests"
        ? <CallDialog account={scope} onClose={() => setCompose(false)} onDone={(rid) => { setCompose(false); pokes.current(); if (rid) go("requests", rid); }} />
        : <EventDialog onClose={() => setCompose(false)} onDone={(did) => { setCompose(false); pokes.current(); go("webhooks", did); }} />)}
    </div>
  );
}

type FeedProps = { live: boolean; picked?: string; pokes: { current: () => void }; onRows: (rows: { id: number; outcome: string }[]) => void; children: ReactNode };

/** How the outcomes divide, as one bar and as the filter. */
function Outcomes({ names, counts, value, onChange, children }: { names: Record<string, string>; counts?: { outcome: string; n: number }[]; value: string; onChange: (v: string) => void; children?: ReactNode }) {
  const n = (o: string) => counts?.find((c) => c.outcome === o)?.n ?? 0;
  const total = Object.keys(names).reduce((s, o) => s + n(o), 0);
  return (
    <section className="card outcomes" aria-label="Outcomes">
      <div className="split-bar" aria-hidden="true">{Object.keys(names).filter(n).map((o) => <i key={o} className={o} style={{ flexGrow: n(o) }} title={`${names[o]}: ${int(n(o))}`} />)}</div>
      <div className="filters"><Segmented label="Outcome" value={value} onChange={onChange} options={[["", <>All{total > 0 && <small>{int(total)}</small>}</>], ...Object.entries(names).filter(([k]) => n(k) || k === value).map(([k, t]) => [k, <><i className={`dot ${k}`} />{t}<small>{int(n(k))}</small></>] as [string, ReactNode])]} />{children}</div>
    </section>
  );
}

function Calls({ live, picked, scope, clear, pokes, onRows, children }: FeedProps & { scope?: string; clear: () => void }) {
  const [outcome, setOutcome] = useState("");
  const [tool, setTool] = useState("");
  const q = new URLSearchParams({ ...(outcome && { outcome }), ...(tool && { tool }), ...(scope && { account: scope }) }).toString();
  const f = useFeed<RequestRow>(`/api/console/requests${q ? `?${q}` : ""}`, live);
  pokes.current = f.poll;
  useEffect(() => { if (f.rows?.length) onRows(f.rows); }, [f.rows, onRows]);
  const who = scope ? f.rows?.find((r) => r.accountId === scope) : undefined;
  return (
    <>
      <Outcomes names={OUTCOME} counts={f.counts} value={outcome} onChange={setOutcome}>
        <select aria-label="Tool" value={tool} onChange={(e) => setTool(e.target.value)}><option value="">All tools</option>{f.tools?.map((t) => <option key={t}>{t}</option>)}</select>
        {scope && <button className="btn" onClick={clear} aria-label="Show all accounts">{who?.business ?? who?.email ?? "One account"}<Icon name="x" /></button>}
      </Outcomes>
      <div className="split">
        <section className="card flush list-card" aria-label="Requests">
          {f.error ? <Failed error={f.error} retry={f.reload} /> : !f.rows ? <Loading rows={12} /> : f.rows.length === 0 ? <Empty>No requests match.</Empty> : (
            <ul className="rows">
              {f.rows.map((r) => (
                <li key={r.id}><a href={`#requests/${r.id}`} aria-current={String(r.id) === picked ? "true" : undefined}>
                  <Tile tone={mark(r.outcome)} icon={SIGN[mark(r.outcome)]} />
                  <span className="t"><b>{r.tool ?? r.method}</b><span className="muted small">{r.business ?? r.email ?? "Unknown caller"}</span></span>
                  <span className="end"><Pill tone={mark(r.outcome)}>{OUTCOME[r.outcome]}</Pill><time className="num muted small" dateTime={r.at} title={stamp(r.at)}>{time(r.at)}</time></span>
                </a></li>
              ))}
              {!f.end && <li className="more"><button className="btn wide" onClick={() => void f.older()}>Show older</button></li>}
            </ul>
          )}
        </section>
        <section className="detail" aria-label="Details">{children}</section>
      </div>
    </>
  );
}

const Back = ({ href, children }: { href: string; children: ReactNode }) => <a className="back" href={href}><Icon name="back" />{children}</a>;
const Path = ({ steps }: { steps: { key: string | number; tone: string; title: ReactNode; text: ReactNode }[] }) => <ol className="path">{steps.map((p) => <li key={p.key} className={p.tone}><span className="node"><Icon name={SIGN[p.tone]} /></span><b>{p.title}</b><span>{p.text}</span></li>)}</ol>;

const outcomeText = (d: Decision, included?: number) =>
  d.allowed
    ? { included: "Allowed, in the allowance", comp: "Allowed, at no charge", credit: "Allowed, from extra calls", overage: "Allowed, charged per call" }[d.paidBy]
    : d.reason === "quota" ? `Refused, ${included ? `${int(included)} ` : ""}calls used up` : d.reason === "budget" ? "Refused, spend limit reached" : d.reason === "blocked" ? "Refused, blocked" : `Refused, needs ${PLAN[d.requiredPlan]}`;

function Call({ id, meta, back }: { id: string; meta: Meta; back: string }) {
  const { data: r, error, reload } = useApi<RequestDetail>(`/api/console/requests/${encodeURIComponent(id)}`);
  if (error && !r) return <div className="card"><Back href={back}>Requests</Back><Failed error={error} retry={reload} /></div>;
  if (!r) return <div className="card"><Loading rows={10} /></div>;
  const t = r.trace, d = t?.decision;
  const incl = (p: string) => meta.plans.find((x) => x.id === p)?.includedCalls ?? 0;
  const rules = t?.rules.filter((x) => Date.parse(x.starts_at) <= Date.parse(t.at) && (!x.ends_at || Date.parse(x.ends_at) > Date.parse(t.at))) ?? [];
  const path: [string, string, string][] = [];
  path.push(["Token", r.outcome === "denied" ? "bad" : "good", r.outcome === "denied" ? "Missing, expired or revoked" : r.client ?? "Accepted"]);
  if (t && d) {
    path.push(["Plan", "good", `${PLAN[d.plan]}${t.account.status === "trialing" ? ", trial" : t.account.status === "past_due" ? ", payment overdue" : ""}`]);
    if (rules.length) path.push(["Exceptions", "good", rules.map(ruleText).join(", ")]);
    path.push(["Feature", !d.allowed && d.reason !== "quota" && d.reason !== "budget" ? "bad" : "good", `${FEATURE[t.feature]}${!d.allowed && d.reason === "feature" ? ` needs ${PLAN[d.requiredPlan]}` : !d.allowed && d.reason === "blocked" ? " is blocked" : ""}`]);
    if (d.allowed || d.reason === "quota" || d.reason === "budget") path.push(["Allowance", d.allowed ? "good" : d.reason === "budget" ? "warn" : "bad", `${int(d.used)} of ${int(incl(d.plan))} used before this call${d.allowed && d.paidBy === "credit" ? ", extra calls pay" : d.allowed && d.overage ? ", charged per call" : ""}`]);
  }
  const limit = t?.account.spend_limit_cents;
  if (d && limit != null && ((d.allowed && d.overage) || (!d.allowed && d.reason === "budget"))) path.push(["Spend limit", d.allowed ? "good" : "bad", d.allowed ? `Within ${aud(limit)} for extra calls` : `${aud(limit)} for extra calls is reached, set by the customer`]);
  path.push(["Result", mark(r.outcome), `${OUTCOME[r.outcome]}, HTTP ${r.status}`]);
  return (
    <article className="inspect">
      <section className="card">
        <Back href={back}>Requests</Back>
        <header className="account-head"><Tile tone={mark(r.outcome)} icon="tool" /><div className="who"><h2>{r.tool ?? r.method}</h2><p className="meta">{r.accountId && <a href={`#accounts/${r.accountId}`}>{r.business ?? r.email}</a>}<span className="num">{stamp(r.at)}</span><span className="num">{ms(r.ms)}</span></p></div><Pill tone={mark(r.outcome)}>{OUTCOME[r.outcome]}</Pill></header>
        <Path steps={path.map(([k, tone, v]) => ({ key: k, tone, title: k, text: v }))} />
      </section>
      {r.whatIf && (
        <Card title="Same call on another plan" icon="layers">
          <ul className="grid g3 what-if">{r.whatIf.map((w) => <li key={w.plan} className="well"><div><b>{PLAN[w.plan]}</b><Pill tone={w.decision.allowed ? "good" : "bad"}>{w.decision.allowed ? "Allowed" : "Refused"}</Pill></div><p className="muted small">{outcomeText(w.decision, incl(w.plan))}</p></li>)}</ul>
        </Card>
      )}
      {r.args !== null && <Card title="Arguments" icon="code" end={<Pill icon="shield">Redacted</Pill>}><Json value={r.args} /></Card>}
    </article>
  );
}

function Deliveries({ live, picked, pokes, onRows, children }: FeedProps) {
  const [outcome, setOutcome] = useState("");
  const f = useFeed<Delivery>(`/api/console/deliveries${outcome ? `?outcome=${outcome}` : ""}`, live);
  pokes.current = f.poll;
  useEffect(() => { if (f.rows?.length) onRows(f.rows); }, [f.rows, onRows]);
  return (
    <>
      <Outcomes names={DELIVERY} counts={f.counts} value={outcome} onChange={setOutcome} />
      <div className="split">
        <section className="card flush list-card" aria-label="Webhook deliveries">
          {f.error ? <Failed error={f.error} retry={f.reload} /> : !f.rows ? <Loading rows={12} /> : f.rows.length === 0 ? <Empty>No deliveries match.</Empty> : (
            <ul className="rows">
              {f.rows.map((r) => (
                <li key={r.id}><a href={`#webhooks/${r.id}`} aria-current={String(r.id) === picked ? "true" : undefined}>
                  <Tile tone={mark(r.outcome)} icon={SIGN[mark(r.outcome)]} />
                  <span className="t"><b>{r.type}</b><span className="muted small">{r.business ?? r.email ?? "No account"}{r.source === "replay" ? ", replay" : r.source === "demo" ? ", test" : ""}</span></span>
                  <span className="end"><Pill tone={mark(r.outcome)}>{DELIVERY[r.outcome]}</Pill><time className="num muted small" dateTime={r.at}>{day(r.at)} {time(r.at).slice(0, 5)}</time></span>
                </a></li>
              ))}
              {!f.end && <li className="more"><button className="btn wide" onClick={() => void f.older()}>Show older</button></li>}
            </ul>
          )}
        </section>
        <section className="detail" aria-label="Details">{children}</section>
      </div>
    </>
  );
}

function DeliveryView({ id, onReplay }: { id: string; onReplay: () => void }) {
  const { data: d, error, reload } = useApi<DeliveryDetail>(`/api/console/deliveries/${encodeURIComponent(id)}`);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  if (error && !d) return <div className="card"><Back href="#webhooks">All webhooks</Back><Failed error={error} retry={reload} /></div>;
  if (!d) return <div className="card"><Loading rows={10} /></div>;
  const replay = async () => {
    setBusy(true);
    try { const r = await api<{ result?: string; outcome?: string }>(`/api/console/deliveries/${id}/replay`, {}); const o = r.outcome ?? r.result ?? ""; toast({ text: `Replayed: ${(DELIVERY[o] ?? o).toLowerCase()}`, bad: o === "failed" }); reload(); onReplay(); }
    catch (e) { toast({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  return (
    <article className="inspect">
      <section className="card">
        <Back href="#webhooks">All webhooks</Back>
        <header className="account-head"><Tile tone={mark(d.outcome)} icon="webhook" /><div className="who"><h2>{d.type.split(".").map((x, i) => <span key={i}>{i > 0 && <>.<wbr /></>}{x}</span>)}</h2><p className="meta">{d.accountId && <a href={`#accounts/${d.accountId}`}>{d.business ?? d.email}</a>}{d.created && <span>Created {ago(new Date(d.created * 1000).toISOString())}</span>}</p></div>
          <button className={`btn ${d.outcome === "failed" ? "primary" : ""}`} disabled={busy || !d.payload} onClick={replay}><Icon name="reset" />Replay</button></header>
        <div className="pills"><Pill tone={mark(d.outcome)}>{DELIVERY[d.outcome]}{d.detail ? `, ${d.detail}` : ""}</Pill></div>
        {d.attempts.length > 0 && <><h3 className="gap">{plural(d.attempts.length, "attempt")}</h3>
          <Path steps={d.attempts.map((a) => ({ key: a.id, tone: mark(a.outcome), title: <span className="num">{stamp(a.at)}</span>, text: `${DELIVERY[a.outcome]}${a.source === "replay" ? ", replay" : a.source === "demo" ? ", test" : ""}${a.detail ? `, ${a.detail}` : ""}` }))} /></>}
      </section>
      <Card title="Payload" icon="code" end={d.eventId && <span className="muted code">{d.eventId}</span>}>{d.payload ? <Json value={d.payload} /> : <p className="muted">Not kept.</p>}</Card>
    </article>
  );
}

const SAMPLES: Record<string, unknown> = {
  check_abn: { abn: "51 824 753 556" },
  calculate_gst: { amount: 1650, mode: "extract" },
  create_invoice: { seller: { name: "Saltbush Coffee", abn: "51 824 753 556" }, buyer: { name: "Kauri Electrical" }, lines: [{ description: "Coffee beans, 10 kg", quantity: 2, unitPrice: 240 }] },
  estimate_bas: { transactions: [{ kind: "sale", amount: 11000 }, { kind: "purchase", amount: 3300 }] },
  check_abns_bulk: { abns: ["51 824 753 556", "53 004 085 616"] },
  account_status: {},
};

/** Find an account by typing; the attention list is the starting point. */
function AccountPicker({ value, onChange }: { value?: string; onChange: (id: string) => void }) {
  const [q, setQ] = useState("");
  const { data } = useApi<{ rows: ListRow[] }>(`/api/console/accounts?filter=all&q=${encodeURIComponent(value && !q ? value : q)}`);
  const rows = data?.rows.slice(0, 30) ?? [];
  useEffect(() => { if (rows.length && !rows.some((r) => r.id === value)) onChange(rows[0].id); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <Field label="Find account"><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name or email" /></Field>
      <Field label="Account"><select value={value ?? ""} onChange={(e) => onChange(e.target.value)}>{rows.length === 0 && <option value="">No match</option>}{rows.map((r) => <option key={r.id} value={r.id}>{r.name}, {r.status === "trialing" ? "Pro trial" : PLAN[r.plan]}</option>)}</select></Field>
    </>
  );
}

/** False once the page has moved on, so a slow answer doesn't pull the reader back. */
function useHere() {
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  return here;
}

function CallDialog({ account, onClose, onDone }: { account?: string; onClose: () => void; onDone: (id: number | null) => void }) {
  const [acct, setAcct] = useState(account);
  const [tool, setTool] = useState("check_abn");
  const [args, setArgs] = useState(() => JSON.stringify(SAMPLES.check_abn, null, 2));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const here = useHere();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    let parsed: unknown;
    try { parsed = JSON.parse(args); } catch { setError("The arguments are not valid JSON."); return; }
    setBusy(true); setError("");
    try { const { requestId } = await api<{ requestId: number | null }>("/api/console/call", { accountId: acct, tool, args: parsed }); if (here.current) onDone(requestId); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Dialog title="Test call" onClose={onClose}>
      <form onSubmit={submit}>
        <AccountPicker value={acct} onChange={setAcct} />
        <Field label="Tool"><select value={tool} onChange={(e) => { setTool(e.target.value); setArgs(JSON.stringify(SAMPLES[e.target.value], null, 2)); }}>{Object.keys(SAMPLES).map((t) => <option key={t}>{t}</option>)}</select></Field>
        <Field label="Arguments"><textarea className="code" rows={8} spellCheck={false} value={args} onChange={(e) => setArgs(e.target.value)} /></Field>
        {error && <p className="error" role="alert">{error}</p>}
        <footer><button type="button" className="btn" onClick={onClose}>Close</button><button className="btn primary" disabled={busy || !acct}>Send call</button></footer>
      </form>
    </Dialog>
  );
}

function EventDialog({ onClose, onDone }: { onClose: () => void; onDone: (id: number) => void }) {
  const [acct, setAcct] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const here = useHere();
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true); setError("");
    try {
      const { id } = await api<{ id: number }>("/api/console/deliveries/test", { accountId: acct, type: f.get("type"), plan: f.get("plan"), fault: f.get("fault") });
      if (here.current) onDone(id);
    } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Dialog title="Test event" onClose={onClose}>
      <form onSubmit={submit}>
        <AccountPicker value={acct} onChange={setAcct} />
        <Field label="Event"><select name="type"><option>invoice.payment_failed</option><option>invoice.paid</option><option>customer.subscription.updated</option><option>customer.subscription.deleted</option></select></Field>
        <Field label="Plan"><select name="plan"><option value="pro">Pro</option><option value="business">Business</option></select></Field>
        <Field label="Delivery"><select name="fault"><option value="none">Normal</option><option value="twice">Sent twice</option><option value="late">A day late</option><option value="signature">Wrong signature</option></select></Field>
        {error && <p className="error" role="alert">{error}</p>}
        <footer><button type="button" className="btn" onClick={onClose}>Close</button><button className="btn primary" disabled={busy || !acct}>Send event</button></footer>
      </form>
    </Dialog>
  );
}
