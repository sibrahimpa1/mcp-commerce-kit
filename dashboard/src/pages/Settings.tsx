import { useState, type FormEvent } from "react";
import { FEATURE, PLAN, api, aud, int, type Feature, type Meta } from "../api";
import { Copy, Field, Segmented, go, useToast } from "../components/ui";
import type { DemoParts } from "../App";

export type Theme = "system" | "light" | "dark";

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
    <div className="page narrow">
      <header className="page-head"><h1>Settings</h1></header>
      <section><div className="section-head"><h3>Connect</h3>{demo && <span className="dim">On your own server</span>}</div>
        <div className="field"><span>Connector URL</span><Copy text={meta.mcpUrl} /></div>
        <div className="field"><span>Claude Code</span><Copy text={`claude mcp add --transport http wattle ${meta.mcpUrl}`} /></div>
        <div className="field"><span>Plugin</span><Copy text={"/plugin marketplace add sibrahimpa1/mcp-commerce-kit\n/plugin install wattle-business-tools@wattle-tools"} /></div>
      </section>
      <section><div className="section-head"><h3>Plans</h3><span className="dim">A$, GST included</span></div>
        <div className="scroll"><table className="plain grid-table"><thead><tr><th><span className="sr">Feature</span></th>{meta.plans.map((p) => <th key={p.id} className="right">{PLAN[p.id]}</th>)}</tr></thead><tbody>
          <tr><th scope="row">Price a month</th>{meta.plans.map((p) => <td key={p.id} className="num right">{aud(p.monthlyCents, 0)}</td>)}</tr>
          <tr><th scope="row">Calls included</th>{meta.plans.map((p) => <td key={p.id} className="num right">{int(p.includedCalls)}</td>)}</tr>
          <tr><th scope="row">Extra call</th>{meta.plans.map((p) => <td key={p.id} className="num right">{p.overageCentsPerCall ? `${p.overageCentsPerCall}c` : "Not sold"}</td>)}</tr>
          {(Object.keys(FEATURE) as Feature[]).map((f) => <tr key={f}><th scope="row">{FEATURE[f]}</th>{meta.plans.map((p) => <td key={p.id} className={`right ${p.features.includes(f) ? "yes" : "no"}`}>{p.features.includes(f) ? "Yes" : "No"}</td>)}</tr>)}
        </tbody></table></div>
      </section>
      <section><div className="section-head"><h3>Partner key</h3></div>
        {key ? (
          <><div className="field"><span>Key, shown once</span><Copy text={key} /></div>
            <div className="field"><span>Add a client</span><Copy text={`curl -X POST ${origin}/partner/v1/clients \\\n  -H "Authorization: Bearer ${key}" -H "Content-Type: application/json" \\\n  -d '${CLIENT}'`} /></div>
            <div className="row" style={{ marginTop: 12 }}>{demo && <button className="btn primary" onClick={() => demo.addClient(key, CLIENT).then((id) => go("accounts", id), (x: Error) => toast({ text: x.message, bad: true }))}>Add this client</button>}<button className="btn" onClick={() => setKey(undefined)}>Done</button></div></>
        ) : (
          <form className="row" onSubmit={create}>
            <Field label="Partner"><input name="name" required maxLength={80} defaultValue="Demo Agency" autoComplete="off" /></Field>
            <Field label="Model"><select value={model} onChange={(e) => setModel(e.target.value)}><option value="reseller">Reseller</option><option value="referral">Referral</option></select></Field>
            {model === "reseller" && <Field label="Name clients see"><input name="label" maxLength={80} placeholder="Wattle" autoComplete="off" /></Field>}
            <button className="btn primary">Create key</button>
          </form>
        )}
      </section>
      <section><div className="section-head"><h3>Appearance</h3></div><Segmented label="Theme" value={theme} options={[["system", "System"], ["light", "Light"], ["dark", "Dark"]]} onChange={setTheme} /></section>
      {meta.billing === "demo" && <section><p className="none">Synthetic data. <a href="https://github.com/sibrahimpa1/mcp-commerce-kit" target="_blank" rel="noreferrer">Source on GitHub</a></p>{demo?.reset}</section>}
      {meta.needsKey && <section><button className="btn" onClick={signOut}>Sign out</button></section>}
    </div>
  );
}
