import { useState, type FormEvent } from "react";
import { FEATURE, PLAN, api, aud, int, type Feature, type Meta } from "../api";
import { Card, Copy, Field, Head, Icon, Pill, Segmented, go, useToast } from "../components/ui";
import { SOURCE, type Theme } from "../nav";
import type { DemoParts } from "../App";

const CLIENT = `{"email":"owner@client.example","businessName":"Client Pty Ltd","plan":"pro"}`;

export default function Settings({ meta, theme, setTheme, signOut, demo }: { meta: Meta; theme: Theme; setTheme: (t: Theme) => void; signOut: () => void; demo?: DemoParts }) {
  const [key, setKey] = useState<string>();
  const [model, setModel] = useState("reseller");
  const toast = useToast();
  const origin = meta.mcpUrl.replace(/\/mcp$/, "");
  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try { setKey((await api<{ apiKey: string }>("/api/gtm/demo-partner", { name: f.get("name"), model, whiteLabelName: f.get("label") || undefined })).apiKey); }
    catch (x) { toast({ text: (x as Error).message, bad: true }); }
  };
  return (
    <div className="page">
      <Head title="Settings" />
      <div className="grid g3 plans">
        {meta.plans.map((p) => (
          <article key={p.id} className="card plan-card">
            <h3>{PLAN[p.id]}</h3>
            <p><b className="figure num">{aud(p.monthlyCents, 0)}</b> <span className="muted">a month</span></p>
            <p className="muted small">{int(p.includedCalls)} calls, {p.overageCentsPerCall ? `then ${p.overageCentsPerCall}c each` : "then it stops"}</p>
            <ul>{(Object.keys(FEATURE) as Feature[]).map((f) => { const has = p.features.includes(f); return <li key={f} className={has ? "" : "muted"}><span className={`tick ${has ? "yes" : ""}`}><Icon name={has ? "check" : "x"} /><span className="sr">{has ? "Yes" : "No"}</span></span>{FEATURE[f]}</li>; })}</ul>
          </article>
        ))}
      </div>
      <p className="muted small">Prices in A$, GST included.</p>
      <div className="grid g2 top">
        <Card title="Connect" icon="plug" end={demo && <Pill>On your own server</Pill>} className="fields">
          <div className="field"><span>Connector URL</span><Copy text={meta.mcpUrl} /></div>
          <div className="field"><span>Claude Code</span><Copy text={`claude mcp add --transport http wattle ${meta.mcpUrl}`} /></div>
          <div className="field"><span>Plugin</span><Copy text={"/plugin marketplace add sibrahimpa1/mcp-commerce-kit\n/plugin install wattle-business-tools@wattle-tools"} /></div>
        </Card>
        <div className="grid">
          <Card title="Partner key" icon="key" className="fields">
            {key ? (
              <><div className="field"><span>Key, shown once</span><Copy text={key} /></div>
                <div className="field"><span>Add a client</span><Copy text={`curl -X POST ${origin}/partner/v1/clients \\\n  -H "Authorization: Bearer ${key}" -H "Content-Type: application/json" \\\n  -d '${CLIENT}'`} /></div>
                <div className="actions">{demo && <button className="btn primary" onClick={() => demo.addClient(key, CLIENT).then((id) => go("accounts", id), (x: Error) => toast({ text: x.message, bad: true }))}>Add this client</button>}<button className="btn" onClick={() => setKey(undefined)}>Done</button></div></>
            ) : (
              <form className="fields" onSubmit={create}>
                <div className="grid g2"><Field label="Partner"><input name="name" required maxLength={80} defaultValue="Demo Agency" autoComplete="off" /></Field>
                  {model === "reseller" && <Field label="Name clients see"><input name="label" maxLength={80} placeholder="Wattle" autoComplete="off" /></Field>}</div>
                <div className="actions"><Segmented label="Model" value={model} options={[["reseller", "Reseller"], ["referral", "Referral"]]} onChange={setModel} /><button className="btn primary push">Create key</button></div>
              </form>
            )}
          </Card>
          <Card title="Appearance" icon="palette" className="fields"><Segmented label="Theme" value={theme} options={[["system", "System"], ["light", "Light"], ["dark", "Dark"]]} onChange={setTheme} /></Card>
          {(meta.billing === "demo" || meta.needsKey) && <section className="card row-card">{meta.billing === "demo" && <><Pill icon="data">Synthetic data</Pill><a href={SOURCE} target="_blank" rel="noreferrer">Source on GitHub</a>{demo?.reset}</>}{meta.needsKey && <button className="btn" onClick={signOut}><Icon name="signout" />Sign out</button>}</section>}
        </div>
      </div>
    </div>
  );
}
