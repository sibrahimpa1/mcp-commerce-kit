/**
 * Shows the pages the server renders itself: consent, checkout and their
 * results. The address after # is the server's own. Forms are sent to the
 * server in the worker; its redirects are followed here.
 */
import { PUBLIC_URL, isServerPath } from "./backend/address";
import "./backend/client";

function show(html: string) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  document.title = doc.title;
  document.head.querySelector("style")?.remove();
  const style = doc.querySelector("style");
  if (style) document.head.append(document.adoptNode(style));
  // The server serves its icon at the root; here it sits under the demo's base.
  doc.querySelectorAll("img").forEach((i) => i.setAttribute("src", import.meta.env.BASE_URL + i.getAttribute("src")!.replace(/^\//, "")));
  document.body.replaceChildren(...doc.body.childNodes);
}

async function visit(path: string, init?: RequestInit): Promise<void> {
  const url = new URL(path, PUBLIC_URL);
  if (url.origin !== PUBLIC_URL || !isServerPath(url.pathname)) return show("<title>Not found</title><p>Not found</p>");
  const res = await fetch(url, init);
  const to = res.headers.get("location");
  if (to) {
    const next = new URL(to, url);
    // Back to the chat. The server only redirects to addresses the client registered.
    if (next.origin === location.origin && next.pathname.startsWith(import.meta.env.BASE_URL)) return location.replace(next);
    history.replaceState(null, "", `#${next.pathname}${next.search}`);
    return visit(next.href);
  }
  show(await res.text());
}

document.addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const body = new URLSearchParams([...new FormData(form)].map(([k, v]) => [k, String(v)]));
  void visit(form.getAttribute("action")!, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
});
const go = () => void visit(location.hash.slice(1) || "/");
window.addEventListener("hashchange", go);
go();
