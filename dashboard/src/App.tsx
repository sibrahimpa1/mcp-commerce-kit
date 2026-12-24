import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, useApi, type Meta } from "./api";
import { Failed, Field, Icon, Loading, Menu, ToastProvider, useRoute } from "./components/ui";
import { NAV, SOURCE, applyTheme, savedTheme, type Theme } from "./nav";
import Accounts from "./pages/Accounts";
import Requests from "./pages/Requests";
import Metering from "./pages/Metering";
import Pricing from "./pages/Pricing";
import Growth from "./pages/Growth";
import Settings from "./pages/Settings";

/** What the live demo adds to the console. The server version passes nothing. */
export interface DemoParts { assistant: string; reset: ReactNode; addClient: (key: string, client: string) => Promise<string> }
const ICON = `${import.meta.env.BASE_URL}favicon.svg`;
/** Addresses from the previous version keep working. */
const MOVED: Record<string, string> = { overview: "growth", channels: "growth", usage: "metering", simulator: "pricing", connect: "settings" };

function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, set] = useState<Theme>(savedTheme);
  useEffect(() => applyTheme(theme), [theme]);
  return [theme, (t) => { set(t); try { localStorage.setItem("theme", t); } catch { /* not saved */ } }];
}

export default function App({ demo }: { demo?: DemoParts }) {
  const [view, id] = useRoute();
  const [theme, setTheme] = useTheme();
  const [signedOut, setSignedOut] = useState(false);
  const [attention, setAttention] = useState(0);
  const meta = useApi<Meta>("/api/console/meta");
  useEffect(() => { const on = () => setSignedOut(true); window.addEventListener("signed-out", on); return () => window.removeEventListener("signed-out", on); }, []);
  useEffect(() => { if (MOVED[view]) location.replace(`#${MOVED[view]}`); }, [view]);
  const page = view === "settings" || NAV.some((n) => n.id === view) ? view : view === "webhooks" ? "requests" : MOVED[view] ?? "accounts";
  useEffect(() => { document.title = `${NAV.find((n) => n.id === page)?.label ?? "Settings"}, Wattle`; }, [page]);
  const signOut = useCallback(async () => { await api("/api/session", {}, "DELETE").catch(() => {}); setSignedOut(true); }, []);

  if (signedOut) return <SignIn onDone={() => { setSignedOut(false); void meta.reload(); }} />;
  return (
    <ToastProvider>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>Skip to content</a>
      <div className="app">
        <aside className="side">
          <a className="logo" href="#accounts" aria-label="Wattle, accounts"><img src={ICON} alt="" />Wattle</a>
          <nav className="nav" aria-label="Main">
            {NAV.map((n) => <a key={n.id} href={`#${n.id}`} aria-current={n.id === page ? "page" : undefined}><span className="ico"><Icon name={n.icon} /></span>{n.label}{n.id === "accounts" && !!attention && <span className="count" aria-label={`${attention} need attention`}>{attention}</span>}</a>)}
            {meta.data?.billing === "demo" && <a href={demo?.assistant ?? "/dev/app-host/"}><span className="ico"><Icon name="assistant" /></span>Assistant</a>}
          </nav>
          <div className="side-foot">
            <div className="nav"><a href="#settings" aria-current={page === "settings" ? "page" : undefined}><span className="ico"><Icon name="settings" /></span>Settings</a></div>
            {meta.data?.billing === "demo" && <Menu label={<><Icon name="data" />Demo data</>}><p>Synthetic data</p>{demo?.reset}<a href={SOURCE} target="_blank" rel="noreferrer"><Icon name="code" />Source on GitHub</a></Menu>}
          </div>
        </aside>
        <main id="main" className="main" tabIndex={-1}>
          <div className="phone-bar"><a className="logo" href="#accounts"><img src={ICON} alt="" />Wattle</a><a className="btn icon" href="#settings" aria-label="Settings" aria-current={page === "settings" ? "page" : undefined}><Icon name="settings" /></a></div>
          {meta.error && !meta.data ? <Failed error={meta.error} retry={meta.reload} /> : !meta.data ? <div className="card"><Loading rows={12} /></div>
            : page === "accounts" ? <Accounts id={view === "accounts" ? id : undefined} meta={meta.data} onCount={setAttention} />
            : page === "requests" ? <Requests view={view === "webhooks" ? "webhooks" : "requests"} id={id} meta={meta.data} />
            : page === "metering" ? <Metering id={id} />
            : page === "pricing" ? <Pricing id={id} />
            : page === "growth" ? <Growth />
            : <Settings meta={meta.data} theme={theme} setTheme={setTheme} signOut={signOut} demo={demo} />}
        </main>
      </div>
    </ToastProvider>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true); setError("");
    try { await api("/api/session", { key: new FormData(e.currentTarget).get("key") }); onDone(); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <main className="sign-in">
      <form className="card" onSubmit={submit}>
        <img src={ICON} alt="" width={52} height={52} /><h1>Wattle console</h1>
        <Field label="Admin key"><input name="key" type="password" autoComplete="current-password" required autoFocus aria-invalid={!!error} aria-describedby="key-error" /></Field>
        <p id="key-error" className="error" role="alert">{error}</p>
        <button className="btn primary wide" disabled={busy}>Sign in</button>
      </form>
    </main>
  );
}
