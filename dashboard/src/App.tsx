import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, useApi, type Meta } from "./api";
import { Failed, Field, Menu, ToastProvider, useRoute } from "./components/ui";
import Accounts from "./pages/Accounts";
import Requests from "./pages/Requests";
import Metering from "./pages/Metering";
import Pricing from "./pages/Pricing";
import Growth from "./pages/Growth";
import Settings, { type Theme } from "./pages/Settings";

const NAV = [
  { id: "accounts", label: "Accounts" },
  { id: "requests", label: "Requests" },
  { id: "metering", label: "Metering" },
  { id: "pricing", label: "Pricing" },
  { id: "growth", label: "Growth" },
  { id: "settings", label: "Settings" },
] as const;
/** What the live demo adds to the console. The server version passes nothing. */
export interface DemoParts { tab: ReactNode; reset: ReactNode; addClient: (key: string, client: string) => Promise<string> }
const ICON = `${import.meta.env.BASE_URL}favicon.svg`;
/** Addresses from the previous version keep working. */
const MOVED: Record<string, string> = { overview: "growth", channels: "growth", usage: "metering", simulator: "pricing", connect: "settings" };

function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, set] = useState<Theme>(() => { try { const t = localStorage.getItem("theme"); return t === "light" || t === "dark" ? t : "system"; } catch { return "system"; } });
  useEffect(() => {
    const dark = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => { document.documentElement.dataset.theme = theme === "system" ? (dark.matches ? "dark" : "light") : theme; };
    apply();
    dark.addEventListener("change", apply);
    return () => dark.removeEventListener("change", apply);
  }, [theme]);
  return [theme, (t) => { set(t); try { localStorage.setItem("theme", t); } catch { /* not saved */ } }];
}

export default function App({ demo }: { demo?: DemoParts }) {
  const [view, id] = useRoute();
  const [theme, setTheme] = useTheme();
  const [signedOut, setSignedOut] = useState(false);
  const meta = useApi<Meta>("/api/console/meta");
  useEffect(() => { const on = () => setSignedOut(true); window.addEventListener("signed-out", on); return () => window.removeEventListener("signed-out", on); }, []);
  useEffect(() => { if (MOVED[view]) location.replace(`#${MOVED[view]}`); }, [view]);
  const page = NAV.some((n) => n.id === view) ? view : view === "webhooks" ? "requests" : MOVED[view] ?? "accounts";
  useEffect(() => { document.title = `${NAV.find((n) => n.id === page)!.label}, Wattle`; }, [page]);
  const signOut = useCallback(async () => { await api("/api/session", {}, "DELETE").catch(() => {}); setSignedOut(true); }, []);

  if (signedOut) return <SignIn onDone={() => { setSignedOut(false); void meta.reload(); }} />;
  return (
    <ToastProvider>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>Skip to content</a>
      <div className="shell">
        <nav className="band" aria-label="Main">
          <a className="brand" href="#accounts" aria-label="Wattle, accounts"><img src={ICON} alt="" width={28} height={28} />Wattle</a>
          {NAV.map((n) => <a key={n.id} className="tab" href={`#${n.id}`} aria-current={n.id === page ? "page" : undefined}>{n.label}</a>)}
          {demo?.tab}
          {meta.data?.billing === "demo" && <Menu label={demo ? "Demo data" : "Demo"}><p>Synthetic data</p>{demo?.reset}<a href="https://github.com/sibrahimpa1/mcp-commerce-kit" target="_blank" rel="noreferrer">Source on GitHub</a></Menu>}
        </nav>
        <main id="main" tabIndex={-1}>
          {meta.error && !meta.data ? <Failed error={meta.error} retry={meta.reload} /> : !meta.data ? null
            : page === "accounts" ? <Accounts id={view === "accounts" ? id : undefined} meta={meta.data} />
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
      <form onSubmit={submit}>
        <img src={ICON} alt="" width={40} height={40} /><h1>Wattle console</h1>
        <Field label="Admin key"><input name="key" type="password" autoComplete="current-password" required autoFocus aria-invalid={!!error} aria-describedby="key-error" /></Field>
        <p id="key-error" className="bad" role="alert">{error}</p>
        <button className="btn primary wide" disabled={busy}>Sign in</button>
      </form>
    </main>
  );
}
