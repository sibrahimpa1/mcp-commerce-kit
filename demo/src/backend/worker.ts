/**
 * Runs the server in a worker and keeps its database in IndexedDB. Tabs share
 * that database: each request holds a lock, and picks up what another tab
 * saved in the meantime.
 */
import initSqlJs from "sql.js";
import wasm from "sql.js/dist/sql-wasm-browser.wasm?url";
import { Demo, answerOwnCalls, type Call, type State } from "./serve";

const realFetch = globalThis.fetch.bind(globalThis);
const engine = realFetch(wasm).then(async (r) => initSqlJs({ wasmBinary: await r.arrayBuffer() }));
const WEEK = 7 * 86_400_000;

const store = (() => {
  const open = new Promise<IDBDatabase>((ok, no) => {
    const r = indexedDB.open("wattle-demo", 1);
    r.onupgradeneeded = () => { r.result.createObjectStore("state"); };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  open.catch(() => {}); // private windows may refuse: the demo then lasts as long as the page
  const run = async <T,>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> => {
    try {
      const tx = (await open).transaction("state", mode);
      const r = fn(tx.objectStore("state"));
      await new Promise<void>((ok, no) => { tx.oncomplete = () => ok(); tx.onabort = () => no(tx.error); });
      return r.result;
    } catch { return undefined; }
  };
  return {
    version: () => run<string>("readonly", (s) => s.get("version")),
    load: () => run<State>("readonly", (s) => s.get("state")),
    save: (state: State, version: string) => run("readwrite", (s) => { s.put(state, "state"); return s.put(version, "version"); }),
  };
})();

let demo: Demo | undefined;
let version: string | undefined;
answerOwnCalls(() => demo!);

async function keep(d: Demo) {
  version = crypto.randomUUID();
  await store.save(d.save(), version);
}
async function current(fresh = false): Promise<Demo> {
  const saved = await store.version();
  if (demo && !fresh && (saved === undefined || saved === version)) return demo;
  const sql = await engine;
  const state = fresh || !saved ? undefined : await store.load();
  demo?.close();
  // The story is about "today", so data older than a week is made again.
  demo = new Demo(sql, state && Date.now() - state.madeAt < WEEK ? state : undefined);
  version = saved;
  await demo.jobs();
  if (demo.changed()) await keep(demo);
  return demo;
}

let last: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request("wattle-demo", fn) as Promise<T>;
  const run = last.then(fn);
  last = run.catch(() => {});
  return run;
}

type Message = { id: number } & (({ kind: "call" } & Call) | { kind: "reset" } | { kind: "made" });
self.onmessage = ({ data }: MessageEvent<Message>) => {
  void exclusive(async () => {
    const d = await current(data.kind === "reset");
    if (data.kind !== "call") return { status: 200, headers: {}, body: null, madeAt: d.madeAt };
    const res = await d.fetch(data);
    const body = res.body ? await res.arrayBuffer() : null;
    if (d.changed()) await keep(d);
    return { status: res.status, headers: Object.fromEntries(res.headers), body, madeAt: d.madeAt };
  }).then(
    (r) => self.postMessage({ id: data.id, ...r }, r.body ? { transfer: [r.body] } : {}),
    (e: Error) => { console.error(e); self.postMessage({ id: data.id, error: e.message }); },
  );
};
setInterval(() => { void exclusive(async () => { const d = await current(); await d.jobs(); if (d.changed()) await keep(d); }); }, 60_000);
