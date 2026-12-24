import { createHash, timingSafeEqual } from "node:crypto";
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from "express";
import type { Config } from "./config.js";
import { page } from "./web/page.js";

/** Constant-time comparison. Hashing first hides the length as well. */
export function safeEqual(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

const CSP = {
  /** Server-rendered pages: no script at all. */
  page: "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  /** The console build. */
  app: "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  /** The local Apps host renders the invoice view in a srcdoc frame, which inherits this policy. */
  devHost: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
};

export function securityHeaders(cfg: Config): RequestHandler {
  const https = cfg.publicUrl.startsWith("https://");
  return (req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    res.set("X-Frame-Options", "DENY");
    // Upgrade links carry a token in the query: never leak it to another origin.
    res.set("Referrer-Policy", "same-origin");
    res.set("Content-Security-Policy", req.path.startsWith("/dev/") ? CSP.devHost : /^\/(oauth|billing)\//.test(req.path) ? CSP.page : CSP.app);
    if (https) res.set("Strict-Transport-Security", "max-age=31536000");
    next();
  };
}

/** Browsers apply form-action to the redirect after a POST too, so the client's callback origin must be listed. */
export function allowFormRedirect(res: Response, redirectUri: string) {
  res.set("Content-Security-Policy", CSP.page.replace("form-action 'self'", `form-action 'self' ${new URL(redirectUri).origin}`));
}

/** Refuse state-changing requests that another site's page started. Non-browser clients send neither header. */
export function sameOriginOnly(req: Request, res: Response, next: NextFunction) {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
  const origin = req.header("origin");
  let ok = req.header("sec-fetch-site") !== "cross-site";
  if (ok && origin !== undefined) {
    try { ok = new URL(origin).host === req.header("host"); } catch { ok = false; }
  }
  if (ok) return next();
  res.status(403).json({ error: "cross-origin request refused" });
}

/** Fixed-window limiter, in memory and bounded. One process, one counter. */
export function rateLimit(max: number, key: (req: Request) => string = (req) => req.ip ?? "unknown", windowMs = 60_000): RequestHandler {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req, res, next) => {
    const now = Date.now();
    const k = key(req);
    let h = hits.get(k);
    if (!h || h.reset <= now) {
      if (hits.size >= 10_000) for (const [id, v] of hits) if (v.reset <= now || hits.size >= 10_000) hits.delete(id);
      hits.set(k, (h = { n: 0, reset: now + windowMs }));
    }
    if (++h.n > max) {
      res.set("Retry-After", String(Math.ceil((h.reset - now) / 1000))).status(429).json({ error: "too many requests" });
      return;
    }
    next();
  };
}

/** Last handler: log the detail, tell the caller only what it can act on. */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = typeof err?.status === "number" && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error(`[http] ${req.method} ${req.path}:`, err instanceof Error ? err.message : err);
  const text = status === 413 ? "request body too large" : status === 500 ? "internal error" : "malformed request";
  if (/^\/(oauth\/authorize|billing\/(?!webhook))/.test(req.path)) res.status(status).send(page("Something went wrong", "<h1>Something went wrong</h1><p>Go back and try again.</p>"));
  else res.status(status).json({ error: text });
};

/** One CSV line. Cells that a spreadsheet would run as a formula are prefixed with a quote. */
export function csvRow(cells: unknown[]): string {
  return cells
    .map((c) => {
      let s = String(c ?? "");
      if (typeof c !== "number" && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(",");
}
