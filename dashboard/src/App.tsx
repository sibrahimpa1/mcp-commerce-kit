import { useEffect, useState } from "react";
import { BarChart3, Calculator, Handshake, Plug, Gauge, Moon, Sun } from "lucide-react";
import Overview from "./pages/Overview";
import Channels from "./pages/Channels";
import Usage from "./pages/Usage";
import Simulator from "./pages/Simulator";
import Connect from "./pages/Connect";

const PAGES = [
  { id: "overview", label: "Funnel & revenue", icon: BarChart3, el: Overview, title: "Go-to-market overview", sub: "From discovery in Claude to paid plan, on one page" },
  { id: "channels", label: "Channels & partners", icon: Handshake, el: Channels, title: "Channels & partners", sub: "Claude directory vs direct vs AI-agency partners" },
  { id: "usage", label: "Usage & limits", icon: Gauge, el: Usage, title: "Usage, quotas and paywalls", sub: "Metered tool calls by plan, and where users hit limits" },
  { id: "simulator", label: "Pricing simulator", icon: Calculator, el: Simulator, title: "Pricing simulator", sub: "Change price, quota or trial and see projected conversion and MRR" },
  { id: "connect", label: "Install & partner API", icon: Plug, el: Connect, title: "Install & partner API", sub: "How users and agencies discover, connect and provision" },
] as const;

export default function App() {
  const [page, setPage] = useState(() => location.hash.slice(1) || "overview");
  const [theme, setTheme] = useState<string | null>(() => { try { return localStorage.getItem("theme"); } catch { return null; } });
  useEffect(() => {
    const on = () => setPage(location.hash.slice(1) || "overview");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  useEffect(() => {
    if (theme) document.documentElement.dataset.theme = theme; else delete document.documentElement.dataset.theme;
  }, [theme]);
  const isDark = theme ? theme === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  const current = PAGES.find((p) => p.id === page) ?? PAGES[0];
  const El = current.el;

  return (
    <div className="flex min-h-screen max-md:flex-col">
      <aside className="w-[232px] shrink-0 border-r px-3 py-5 max-md:w-full max-md:border-r-0 max-md:border-b max-md:py-3" style={{ borderColor: "var(--line)", background: "var(--surface)" }}>
        <div className="mb-6 flex items-center gap-2.5 px-2 max-md:mb-3">
          <img src="/favicon.svg" alt="" className="h-8 w-8" />
          <div><div className="text-[15px] font-semibold leading-tight">Wattle</div><div className="faint text-[11px]">MCP commerce · GTM</div></div>
        </div>
        <nav className="space-y-0.5 max-md:flex max-md:gap-1 max-md:space-y-0 max-md:overflow-x-auto">
          {PAGES.map((p) => {
            const active = p.id === current.id;
            return (
              <a key={p.id} href={`#${p.id}`} className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium whitespace-nowrap"
                style={{ background: active ? "var(--brand-soft)" : undefined, color: active ? "var(--brand)" : "var(--ink-2)" }} aria-current={active ? "page" : undefined}>
                <p.icon size={16} strokeWidth={2} /> {p.label}
              </a>
            );
          })}
        </nav>
        <div className="faint mt-8 px-2 text-[11px] leading-relaxed max-md:hidden">Synthetic launch data (AU → NZ → UK) plus live events from this server.</div>
      </aside>
      <main className="min-w-0 flex-1 px-6 py-6 max-md:px-4">
        <header className="mb-5 flex items-start justify-between gap-4">
          <div><h1 className="text-[22px] font-semibold tracking-tight">{current.title}</h1><p className="muted text-[13px]">{current.sub}</p></div>
          <button aria-label="Toggle theme" className="card p-2" onClick={() => { const t = isDark ? "light" : "dark"; setTheme(t); try { localStorage.setItem("theme", t); } catch { /* storage unavailable */ } }}>
            {isDark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </header>
        <El />
      </main>
    </div>
  );
}
