import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { api } from "../../dashboard/src/api";
import "../../dashboard/src/index.css";
import App, { type DemoParts } from "../../dashboard/src/App";
import { Failed, Loading } from "../../dashboard/src/components/ui";
import { reset } from "./backend/client";

const chat = `${import.meta.env.BASE_URL}chat/`;

function Reset() {
  const [busy, setBusy] = useState(false);
  return <button className="btn" disabled={busy} onClick={() => { setBusy(true); void reset().then(() => { history.replaceState(null, "", location.pathname); location.reload(); }); }}>Reset demo</button>;
}

const demo: DemoParts = {
  tab: <a className="tab" href={chat}>Chat</a>,
  reset: <Reset />,
  addClient: async (key, client) => {
    const r = await fetch("/partner/v1/clients", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: client });
    const data = (await r.json()) as { error?: string; account: { id: string } };
    if (!r.ok) throw new Error(data.error);
    return data.account.id;
  },
};

const root = createRoot(document.getElementById("root")!);
root.render(<div className="shell"><nav className="band" /><main><Loading rows={12} /></main></div>);

/** Without an address, open an overdue account: its next two weeks show the most. */
async function start() {
  const { rows } = await api<{ rows: { id: string; reason: string | null }[] }>("/api/console/accounts");
  if (location.hash.length < 2) {
    const first = rows.find((r) => r.reason === "past_due") ?? rows[0];
    if (first) history.replaceState(null, "", `#accounts/${first.id}`);
  }
  root.render(<StrictMode><App demo={demo} /></StrictMode>);
}
start().catch((e) => root.render(<Failed error={e} retry={() => location.reload()} />));
