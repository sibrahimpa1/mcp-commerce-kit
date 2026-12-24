import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { FEATURE, PLAN, ago, api, day, int, plural, stamp, time, useApi, type Decision, type Delivery, type DeliveryDetail, type ListRow, type Meta, type Outcome, type RequestDetail, type RequestRow } from "../api";
import { Dialog, Empty, Failed, Field, Json, Loading, Segmented, go, useToast } from "../components/ui";
import { ruleText } from "./Track";

const OUTCOME: Record<Outcome, string> = { ok: "Served", gated: "Needs a plan", quota: "Out of calls", error: "Failed", denied: "Not signed in" };
const DELIVERY: Record<string, string> = { applied: "Applied", duplicate: "Duplicate", ignored: "Ignored", stale: "Out of date", unmatched: "No account", rejected: "Bad signature", failed: "Failed" };
const mark = (o: string) => (o === "ok" || o === "applied" ? "good" : ["error", "failed", "rejected", "denied"].includes(o) ? "bad" : "mid");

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
  const older = async () => {
    const r = await api<{ rows: T[] }>(`${path}${sep}before=${rows!.at(-1)!.id}`);
    setRows((x) => [...(x ?? []), ...r.rows]); setEnd(r.rows.length < 100);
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
  return (
    <div className={`split wide-list ${picked ? "has-detail" : ""}`}>
      <section className="list" aria-label={view === "requests" ? "Requests" : "Webhook deliveries"}>
        <div className="list-head inline">
          <h1 className="sr">Requests</h1>
          <Segmented label="Show" value={view} options={[["requests", "Requests"], ["webhooks", "Webhooks"]]} onChange={(v) => go(v)} />
          <label className="check"><input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />Live</label>
          {meta.billing === "demo" && <button className="btn primary push" onClick={() => setCompose(true)}>{view === "requests" ? "Test call" : "Test event"}</button>}
        </div>
        {view === "requests" ? <Calls live={live} picked={picked} scope={scope} clear={() => { setScope(undefined); go("requests"); }} pokes={pokes} /> : <Deliveries live={live} picked={picked} pokes={pokes} />}
      </section>
      <section className="detail" aria-label="Details">
        {!picked ? <Empty>{view === "requests" ? "Pick a request." : "Pick a delivery."}</Empty> : view === "requests" ? <Call key={picked} id={picked} meta={meta} back={scope ? `#requests/account:${scope}` : "#requests"} /> : <DeliveryView key={picked} id={picked} onReplay={() => pokes.current()} />}
      </section>
      {compose && (view === "requests"
        ? <CallDialog account={scope} onClose={() => setCompose(false)} onDone={(rid) => { setCompose(false); pokes.current(); if (rid) go("requests", rid); }} />
        : <EventDialog onClose={() => setCompose(false)} onDone={(did) => { setCompose(false); pokes.current(); go("webhooks", did); }} />)}
    </div>
  );
}

function Calls({ live, picked, scope, clear, pokes }: { live: boolean; picked?: string; scope?: string; clear: () => void; pokes: { current: () => void } }) {
  const [outcome, setOutcome] = useState("");
  const [tool, setTool] = useState("");
  const q = new URLSearchParams({ ...(outcome && { outcome }), ...(tool && { tool }), ...(scope && { account: scope }) }).toString();
  const f = useFeed<RequestRow>(`/api/console/requests${q ? `?${q}` : ""}`, live);
  pokes.current = f.poll;
  const n = (o: string) => f.counts?.find((c) => c.outcome === o)?.n;
  const who = scope ? f.rows?.find((r) => r.accountId === scope) : undefined;
  return (
    <>
      <div className="filters">
        <select aria-label="Outcome" value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="">All outcomes</option>{Object.entries(OUTCOME).map(([k, t]) => <option key={k} value={k}>{t}{n(k) ? ` (${n(k)})` : ""}</option>)}</select>
        <select aria-label="Tool" value={tool} onChange={(e) => setTool(e.target.value)}><option value="">All tools</option>{f.tools?.map((t) => <option key={t}>{t}</option>)}</select>
        {scope && <button className="btn" onClick={clear} aria-label="Show all accounts">{who?.business ?? who?.email ?? "One account"} ×</button>}
      </div>
      {f.error ? <Failed error={f.error} retry={f.reload} /> : !f.rows ? <Loading rows={12} /> : f.rows.length === 0 ? <Empty>No requests match.</Empty> : (
        <ul className="rows log">
          {f.rows.map((r) => (
            <li key={r.id}><a href={`#requests/${r.id}`} aria-current={String(r.id) === picked ? "true" : undefined}>
              <time className="num" dateTime={r.at} title={stamp(r.at)}>{time(r.at)}</time><b className="mono">{r.tool ?? r.method}</b><span className={`outcome ${mark(r.outcome)}`}>{OUTCOME[r.outcome]}</span>
              <span className="who">{r.business ?? r.email ?? "Unknown caller"}</span><span className="num right ms">{r.ms < 10 ? r.ms.toFixed(1) : Math.round(r.ms)} ms</span>
            </a></li>
          ))}
          {!f.end && <li><button className="btn wide" onClick={() => void f.older()}>Show older</button></li>}
        </ul>
      )}
    </>
  );
}

const outcomeText = (d: Decision, included?: number) =>
  d.allowed
    ? { included: "Allowed, in the allowance", comp: "Allowed, at no charge", credit: "Allowed, from extra calls", overage: "Allowed, charged per call" }[d.paidBy]
    : d.reason === "quota" ? `Refused, ${included ? `${int(included)} ` : ""}calls used up` : d.reason === "blocked" ? "Refused, blocked" : `Refused, needs ${PLAN[d.requiredPlan]}`;

function Call({ id, meta, back }: { id: string; meta: Meta; back: string }) {
  const { data: r, error, reload } = useApi<RequestDetail>(`/api/console/requests/${encodeURIComponent(id)}`);
  if (error && !r) return <><a className="back" href={back}>Requests</a><Failed error={error} retry={reload} /></>;
  if (!r) return <Loading rows={10} />;
  const t = r.trace, d = t?.decision;
  const incl = (p: string) => meta.plans.find((x) => x.id === p)?.includedCalls ?? 0;
  const rules = t?.rules.filter((x) => Date.parse(x.starts_at) <= Date.parse(t.at) && (!x.ends_at || Date.parse(x.ends_at) > Date.parse(t.at))) ?? [];
  const path: [string, string, string][] = [];
  path.push(["Token", r.outcome === "denied" ? "bad" : "good", r.outcome === "denied" ? "Missing, expired or revoked" : r.client ?? "Accepted"]);
  if (t && d) {
    path.push(["Plan", "good", `${PLAN[d.plan]}${t.account.status === "trialing" ? ", trial" : t.account.status === "past_due" ? ", payment overdue" : ""}`]);
    if (rules.length) path.push(["Exceptions", "good", rules.map(ruleText).join(", ")]);
    path.push(["Feature", !d.allowed && d.reason !== "quota" ? "bad" : "good", `${FEATURE[t.feature]}${!d.allowed && d.reason === "feature" ? ` needs ${PLAN[d.requiredPlan]}` : !d.allowed && d.reason === "blocked" ? " is blocked" : ""}`]);
    if (d.allowed || d.reason === "quota") path.push(["Allowance", d.allowed ? "good" : "bad", `${int(d.used)} of ${int(incl(d.plan))} used before this call${d.allowed && d.paidBy === "credit" ? ", extra calls pay" : d.allowed && d.overage ? ", charged per call" : ""}`]);
  }
  path.push(["Result", mark(r.outcome), `${OUTCOME[r.outcome]}, HTTP ${r.status}`]);
  return (
    <article className="inspect">
      <a className="back" href={back}>Requests</a>
      <header><h2 className="mono">{r.tool ?? r.method}</h2><p className="sub"><span>{stamp(r.at)}</span><span>{r.ms < 10 ? r.ms.toFixed(1) : Math.round(r.ms)} ms</span>{r.accountId && <a href={`#accounts/${r.accountId}`}>{r.business ?? r.email}</a>}</p></header>
      <ol className="path">{path.map(([k, tone, v]) => <li key={k} className={tone}><b>{k}</b><span>{v}</span></li>)}</ol>
      {r.whatIf && (
        <section><div className="section-head"><h3>Same call on another plan</h3></div>
          <table className="plain"><tbody>{r.whatIf.map((w) => <tr key={w.plan}><th scope="row">{PLAN[w.plan]}</th><td className={w.decision.allowed ? "yes" : "no"}>{outcomeText(w.decision, incl(w.plan))}</td></tr>)}</tbody></table>
        </section>
      )}
      {r.args !== null && <section><div className="section-head"><h3>Arguments</h3><span className="dim">Redacted</span></div><Json value={r.args} /></section>}
    </article>
  );
}

function Deliveries({ live, picked, pokes }: { live: boolean; picked?: string; pokes: { current: () => void } }) {
  const [outcome, setOutcome] = useState("");
  const f = useFeed<Delivery>(`/api/console/deliveries${outcome ? `?outcome=${outcome}` : ""}`, live);
  pokes.current = f.poll;
  return (
    <>
      <div className="filters"><select aria-label="Outcome" value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="">All outcomes</option>{Object.entries(DELIVERY).map(([k, t]) => { const n = f.counts?.find((c) => c.outcome === k)?.n; return <option key={k} value={k}>{t}{n ? ` (${n})` : ""}</option>; })}</select></div>
      {f.error ? <Failed error={f.error} retry={f.reload} /> : !f.rows ? <Loading rows={12} /> : f.rows.length === 0 ? <Empty>No deliveries match.</Empty> : (
        <ul className="rows log hooks">
          {f.rows.map((r) => (
            <li key={r.id}><a href={`#webhooks/${r.id}`} aria-current={String(r.id) === picked ? "true" : undefined}>
              <time className="num" dateTime={r.at}>{day(r.at)} {time(r.at).slice(0, 5)}</time><b className="mono">{r.type}</b><span className={`outcome ${mark(r.outcome)}`}>{DELIVERY[r.outcome]}</span>
              <span className="who">{r.business ?? r.email ?? "No account"}</span><span className="right">{r.source === "replay" ? "Replay" : r.source === "demo" ? "Test" : ""}</span>
            </a></li>
          ))}
          {!f.end && <li><button className="btn wide" onClick={() => void f.older()}>Show older</button></li>}
        </ul>
      )}
    </>
  );
}

function DeliveryView({ id, onReplay }: { id: string; onReplay: () => void }) {
  const { data: d, error, reload } = useApi<DeliveryDetail>(`/api/console/deliveries/${encodeURIComponent(id)}`);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  if (error && !d) return <><a className="back" href="#webhooks">Webhooks</a><Failed error={error} retry={reload} /></>;
  if (!d) return <Loading rows={10} />;
  const replay = async () => {
    setBusy(true);
    try { const r = await api<{ result?: string; outcome?: string }>(`/api/console/deliveries/${id}/replay`, {}); const o = r.outcome ?? r.result ?? ""; toast({ text: `Replayed: ${(DELIVERY[o] ?? o).toLowerCase()}`, bad: o === "failed" }); reload(); onReplay(); }
    catch (e) { toast({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  return (
    <article className="inspect">
      <a className="back" href="#webhooks">Webhooks</a>
      <header className="account-head"><div><h2 className="mono">{d.type}</h2><p className="sub"><span>{DELIVERY[d.outcome]}{d.detail ? `, ${d.detail}` : ""}</span>{d.accountId && <a href={`#accounts/${d.accountId}`}>{d.business ?? d.email}</a>}</p></div>
        <div className="actions"><button className={`btn ${d.outcome === "failed" ? "primary" : ""}`} disabled={busy || !d.payload} onClick={replay}>Replay</button></div></header>
      {d.attempts.length > 0 && (
        <section><div className="section-head"><h3>{plural(d.attempts.length, "attempt")}</h3><span className="dim mono">{d.eventId}</span></div>
          <ol className="path">{d.attempts.map((a) => <li key={a.id} className={mark(a.outcome)}><b className="num">{stamp(a.at)}</b><span>{DELIVERY[a.outcome]}{a.source === "replay" ? ", replay" : a.source === "demo" ? ", test" : ""}{a.detail ? `, ${a.detail}` : ""}</span></li>)}</ol>
          {d.created && <p className="none">Event created {ago(new Date(d.created * 1000).toISOString())}</p>}
        </section>
      )}
      <section><div className="section-head"><h3>Payload</h3></div>{d.payload ? <Json value={d.payload} /> : <p className="none">Not kept.</p>}</section>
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

function CallDialog({ account, onClose, onDone }: { account?: string; onClose: () => void; onDone: (id: number | null) => void }) {
  const [acct, setAcct] = useState(account);
  const [tool, setTool] = useState("check_abn");
  const [args, setArgs] = useState(() => JSON.stringify(SAMPLES.check_abn, null, 2));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    let parsed: unknown;
    try { parsed = JSON.parse(args); } catch { setError("The arguments are not valid JSON."); return; }
    setBusy(true); setError("");
    try { onDone((await api<{ requestId: number | null }>("/api/console/call", { accountId: acct, tool, args: parsed })).requestId); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Dialog title="Test call" onClose={onClose}>
      <form onSubmit={submit}>
        <AccountPicker value={acct} onChange={setAcct} />
        <Field label="Tool"><select value={tool} onChange={(e) => { setTool(e.target.value); setArgs(JSON.stringify(SAMPLES[e.target.value], null, 2)); }}>{Object.keys(SAMPLES).map((t) => <option key={t}>{t}</option>)}</select></Field>
        <Field label="Arguments"><textarea className="mono" rows={8} spellCheck={false} value={args} onChange={(e) => setArgs(e.target.value)} /></Field>
        {error && <p className="bad" role="alert">{error}</p>}
        <footer><button type="button" className="btn" onClick={onClose}>Close</button><button className="btn primary" disabled={busy || !acct}>Send call</button></footer>
      </form>
    </Dialog>
  );
}

function EventDialog({ onClose, onDone }: { onClose: () => void; onDone: (id: number) => void }) {
  const [acct, setAcct] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true); setError("");
    try {
      onDone((await api<{ id: number }>("/api/console/deliveries/test", { accountId: acct, type: f.get("type"), plan: f.get("plan"), fault: f.get("fault") })).id);
    } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Dialog title="Test event" onClose={onClose}>
      <form onSubmit={submit}>
        <AccountPicker value={acct} onChange={setAcct} />
        <Field label="Event"><select name="type"><option>invoice.payment_failed</option><option>invoice.paid</option><option>customer.subscription.updated</option><option>customer.subscription.deleted</option></select></Field>
        <Field label="Plan"><select name="plan"><option value="pro">Pro</option><option value="business">Business</option></select></Field>
        <Field label="Delivery"><select name="fault"><option value="none">Normal</option><option value="twice">Sent twice</option><option value="late">A day late</option><option value="signature">Wrong signature</option></select></Field>
        {error && <p className="bad" role="alert">{error}</p>}
        <footer><button type="button" className="btn" onClick={onClose}>Close</button><button className="btn primary" disabled={busy || !acct}>Send event</button></footer>
      </form>
    </Dialog>
  );
}
