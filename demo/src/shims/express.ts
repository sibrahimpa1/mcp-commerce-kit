/**
 * A small Express: the routing, request and response behaviour the server
 * relies on, answering with web-standard Response objects. The routes
 * themselves are the server's own files. test/contract.test.ts holds this
 * against the real Express.
 */
import { Buffer } from "./buffer";

type Next = (err?: unknown) => void;
export type Handler = (req: Req, res: Res, next: Next) => unknown;
type ErrorHandler = (err: unknown, req: Req, res: Res, next: Next) => unknown;
type Path = string | RegExp | (string | RegExp)[];
interface Layer { method: string | null; paths: { re: RegExp; keys: string[] }[] | null; prefix: boolean; handlers: (Handler | ErrorHandler)[] }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function compile(path: string | RegExp, prefix: boolean) {
  if (path instanceof RegExp) return { re: path, keys: [] };
  const keys: string[] = [];
  const src = path.replace(/\/+$/, "").split("/").map((s) => (s.startsWith(":") ? (keys.push(s.slice(1)), "([^/]+)") : escapeRe(s))).join("/");
  return { re: new RegExp(`^${src}${prefix ? "(?=/|$)" : "/?$"}`, "i"), keys };
}

export class Req {
  params: Record<string, string> = {};
  query: Record<string, string | string[]>;
  body: unknown;
  ip = "127.0.0.1";
  path: string;
  constructor(public method: string, public url: string, public headers: Record<string, string>, public raw: Uint8Array) {
    const u = new URL(url, "http://x");
    this.path = u.pathname;
    this.query = {};
    for (const k of new Set(u.searchParams.keys())) { const all = u.searchParams.getAll(k); this.query[k] = all.length > 1 ? all : all[0]; }
  }
  header(name: string) { return this.headers[name.toLowerCase()]; }
}

export class Res {
  statusCode = 200;
  headersSent = false;
  destroyed = false;
  private headers = new Headers();
  private chunks: Uint8Array[] = [];
  private on_: Record<string, (() => void)[]> = {};
  done: Promise<Response>;
  private resolve!: (r: Response) => void;
  constructor(private req: Req) { this.done = new Promise((r) => { this.resolve = r; }); }
  on(event: string, fn: () => void) { (this.on_[event] ??= []).push(fn); return this; }
  status(n: number) { this.statusCode = n; return this; }
  set(k: string | Record<string, string>, v?: string) { for (const [a, b] of typeof k === "string" ? [[k, String(v)]] : Object.entries(k)) this.headers.set(a, b); return this; }
  setHeader(k: string, v: string | number) { this.headers.set(k, String(v)); return this; }
  getHeader(k: string) { return this.headers.get(k) ?? undefined; }
  type(t: string) { return this.set("Content-Type", t.includes("/") ? `${t}; charset=utf-8` : t); }
  attachment(name: string) { return this.set("Content-Disposition", `attachment; filename=${name}`); }
  writeHead(status: number, headers: Record<string, string> = {}) { this.status(status).set(headers); return this; }
  write(chunk: string | Uint8Array) { this.headersSent = true; this.chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk); return true; }
  end(chunk?: string | Uint8Array) {
    if (chunk) this.write(chunk);
    this.headersSent = true;
    const body = new Uint8Array(this.chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of this.chunks) { body.set(c, at); at += c.length; }
    const empty = this.statusCode === 204 || this.statusCode === 304 || this.req.method === "HEAD";
    this.resolve(new Response(empty ? null : body, { status: this.statusCode, headers: this.headers }));
    for (const fn of this.on_.finish ?? []) fn();
    return this;
  }
  send(body: string) { if (!this.headers.has("content-type")) this.type("text/html"); return this.end(body); }
  json(body: unknown) { if (!this.headers.has("content-type")) this.type("application/json"); return this.end(JSON.stringify(body)); }
  redirect(status: number | string, url?: string) {
    return (typeof status === "number" ? this.status(status).set("Location", url!) : this.status(302).set("Location", status)).end();
  }
}

export class RouterShim {
  private layers: Layer[] = [];
  private add(method: string | null, prefix: boolean, args: unknown[]) {
    const first = args[0];
    const hasPath = typeof first === "string" || first instanceof RegExp || (Array.isArray(first) && typeof first[0] !== "function");
    const paths = hasPath ? [first as Path].flat().map((p) => compile(p, prefix)) : null;
    const handlers = (hasPath ? args.slice(1) : args).flat().map((h) => (h instanceof RouterShim ? (req: Req, res: Res, next: Next) => h.handle(req, res, next) : h)) as Handler[];
    this.layers.push({ method, paths, prefix, handlers });
    return this;
  }
  use(...a: unknown[]) { return this.add(null, true, a); }
  all(...a: unknown[]) { return this.add(null, false, a); }
  get(...a: unknown[]) { return this.add("GET", false, a); }
  post(...a: unknown[]) { return this.add("POST", false, a); }
  delete(...a: unknown[]) { return this.add("DELETE", false, a); }

  handle(req: Req, res: Res, out: Next) {
    const path = req.path, before = req.params;
    let i = 0;
    const layer: Next = (err) => {
      req.path = path; req.params = before;
      while (i < this.layers.length) {
        const l = this.layers[i++];
        if (l.method && l.method !== req.method && !(l.method === "GET" && req.method === "HEAD")) continue;
        if (l.paths) {
          const hit = l.paths.map((p) => ({ p, m: p.re.exec(path) })).find((x) => x.m);
          if (!hit) continue;
          try { req.params = { ...before, ...Object.fromEntries(hit.p.keys.map((k, n) => [k, decodeURIComponent(hit.m![n + 1])])) }; }
          catch { return out(Object.assign(new Error("bad path"), { status: 400 })); }
          if (l.prefix) req.path = path.slice(hit.m![0].length) || "/";
        }
        let h = 0;
        const step: Next = (e) => {
          const fn = l.handlers[h++];
          if (!fn) return layer(e);
          // As in Express, a handler with four parameters is for errors only.
          if ((e !== undefined) !== (fn.length === 4)) return step(e);
          let called = false;
          const next: Next = (x) => { if (!called) { called = true; step(x); } };
          try {
            const r = e !== undefined ? (fn as ErrorHandler)(e, req, res, next) : (fn as Handler)(req, res, next);
            if (r instanceof Promise) r.catch(next);
          } catch (x) { next(x); }
        };
        return step(err);
      }
      out(err);
    };
    layer();
  }
}

export class AppShim extends RouterShim {
  disable() { return this; }
  set() { return this; }
  /** Answer one request. */
  fetch(req: Req): Promise<Response> {
    const res = new Res(req);
    this.handle(req, res, (err) => {
      if (err) console.error(err);
      if (!res.headersSent) res.status(err ? 500 : 404).json({ error: err ? "internal error" : "not found" });
    });
    return res.done;
  }
}

const KB: Record<string, number> = { kb: 1024, mb: 1024 ** 2 };
const size = (s = "100kb") => { const m = /^(\d+)(kb|mb)$/.exec(s)!; return Number(m[1]) * KB[m[2]]; };
const parser = (type: string, parse: (text: string, raw: Uint8Array) => unknown) => (o: { limit?: string } = {}): Handler => (req, _res, next) => {
  if (req.body !== undefined || !req.raw.length || !req.header("content-type")?.startsWith(type)) return next();
  if (req.raw.length > size(o.limit)) return next(Object.assign(new Error("request entity too large"), { status: 413 }));
  try { req.body = parse(new TextDecoder().decode(req.raw), req.raw); } catch { return next(Object.assign(new Error("bad body"), { status: 400 })); }
  next();
};
export const json = parser("application/json", (t) => {
  if (!/^\s*[{[]/.test(t)) throw new Error("only objects and arrays");
  return JSON.parse(t);
});
export const raw = parser("application/json", (_t, bytes) => Buffer.from(bytes));
export const urlencoded = parser("application/x-www-form-urlencoded", (t) => Object.fromEntries(new URLSearchParams(t)));
const files = (): Handler => (_req, _res, next) => next();

export const Router = () => new RouterShim();
const express = () => new AppShim();
export default Object.assign(express, { Router, json, raw, urlencoded, static: files });
