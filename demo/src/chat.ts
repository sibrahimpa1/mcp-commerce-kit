/** The reference chat host of the repo, signed in as a demo customer, talking to the server in the worker. */
import "../../server/ui/host/host.css";
import "./chat.css";
import { start, store } from "../../server/ui/host/chat";
import { PUBLIC_URL } from "./backend/address";
import { madeAt } from "./backend/client";

const here = `${location.origin}${import.meta.env.BASE_URL}chat/`;
const open = (url: string) => `${import.meta.env.BASE_URL}open/#${url.slice(PUBLIC_URL.length)}`;
const OWNER = { email: "owner@saltbush.example", business_name: "Saltbush Coffee Roasters" };
const KEYS = ["client", "tokens", "verifier", "discovery", "result"];
const $ = (id: string) => document.getElementById(id)!;
const forget = () => KEYS.forEach((k) => store.set(k, undefined));

/** Answer the consent form as the demo customer. After "Sign out" the visitor gets the form itself. */
async function signIn(url: URL): Promise<string | undefined> {
  if (store.get("signedOut")) { location.assign(open(url.href)); return new Promise(() => {}); }
  const form = new URLSearchParams([...url.searchParams, ...Object.entries(OWNER)]);
  const res = await fetch(url.origin + url.pathname, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  return new URL(res.headers.get("location") ?? here).searchParams.get("code") ?? undefined;
}

$("new").addEventListener("click", () => { store.set("result", undefined); location.reload(); });
$("out").addEventListener("click", () => { forget(); store.set("signedOut", true); location.reload(); });

async function run() {
  // A session from before a reset means nothing to the new database.
  const made = await madeAt();
  if (store.get("madeAt") !== made) { forget(); store.set("signedOut", undefined); store.set("madeAt", made); }
  start({
    mcpUrl: new URL("/mcp", PUBLIC_URL), redirect: here, signIn,
    openLink: (url) => { if (url.startsWith(`${PUBLIC_URL}/`)) window.open(open(url), "_blank", "noopener"); },
    resume: store.get("result"),
    onResult: (r) => store.set("result", r),
  });
}
run().catch((e: Error) => { $("status").textContent = `Error: ${e.message}`; });
