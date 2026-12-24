import type { IconName } from "./icons";

/** The console's pages. The assistant page (server/ui/host) shows the same navigation. */
export const NAV: { id: string; label: string; icon: IconName }[] = [
  { id: "accounts", label: "Accounts", icon: "accounts" },
  { id: "requests", label: "Requests", icon: "requests" },
  { id: "metering", label: "Metering", icon: "metering" },
  { id: "pricing", label: "Pricing", icon: "pricing" },
  { id: "growth", label: "Growth", icon: "growth" },
];
export const SOURCE = "https://github.com/sibrahimpa1/mcp-commerce-kit";

export type Theme = "system" | "light" | "dark";
export function savedTheme(): Theme { try { const t = localStorage.getItem("theme"); return t === "light" || t === "dark" ? t : "system"; } catch { return "system"; } }
/** Put the theme on the page and follow the system while that is the choice. Returns a stop function. */
export function applyTheme(theme: Theme): () => void {
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = () => { document.documentElement.dataset.theme = theme === "system" ? (dark.matches ? "dark" : "light") : theme; };
  apply();
  dark.addEventListener("change", apply);
  return () => dark.removeEventListener("change", apply);
}
