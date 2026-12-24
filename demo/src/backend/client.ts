/** The page's side: requests to the server's paths go to the worker, everything else to the network as usual. */
import { PUBLIC_URL, isServerPath } from "./address";

interface Answer { id: number; error?: string; status: number; headers: Record<string, string>; body: ArrayBuffer | null; madeAt: number }

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
const waiting = new Map<number, (a: Answer) => void>();
let n = 0;
worker.onmessage = ({ data }: MessageEvent<Answer>) => { waiting.get(data.id)?.(data); waiting.delete(data.id); };
worker.onerror = () => { for (const [id, done] of waiting) done({ id, error: "The demo could not start in this browser.", status: 0, headers: {}, body: null, madeAt: 0 }); waiting.clear(); };

const ask = (m: object) => new Promise<Answer>((ok, no) => {
  waiting.set(++n, (a) => (a.error ? no(new TypeError(a.error)) : ok(a)));
  worker.postMessage({ ...m, id: n });
});

const network = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, location.href);
  if (!(url.origin === PUBLIC_URL || url.origin === location.origin) || !isServerPath(url.pathname)) return network(input, init);
  // `redirect` is dropped: answers are handed over as they are, so the caller sees a redirect itself.
  const req = new Request(input instanceof Request ? input : url, { ...init, redirect: "follow" });
  const headers = { ...Object.fromEntries(req.headers) };
  const a = await ask({ kind: "call", method: req.method, url: url.pathname + url.search, headers, body: new Uint8Array(await req.arrayBuffer()) });
  return new Response(a.body, { status: a.status, headers: a.headers });
};

/** When the demo data was made. Changes on reset, also when another tab did it. */
export const madeAt = async () => (await ask({ kind: "made" })).madeAt;
export async function reset() {
  await ask({ kind: "reset" });
  for (const k of Object.keys(sessionStorage)) if (k.startsWith("wattle-host:")) sessionStorage.removeItem(k);
}
