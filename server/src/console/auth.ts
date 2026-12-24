import { createHmac } from "node:crypto";
import { Router, json, type Request, type RequestHandler } from "express";
import type { Config } from "../config.js";
import { rateLimit, safeEqual } from "../http.js";

/**
 * Operator sign-in for the console. With ADMIN_API_KEY set, the key is traded
 * once for a 12-hour cookie that scripts on the page can't read; API clients
 * may keep sending x-admin-key. Without a key (localhost only, see config) the
 * console is open.
 */
const COOKIE = "wattle_console";
const TTL = 12 * 3600;

const sign = (cfg: Config, exp: string) => createHmac("sha256", `${cfg.linkSecret}:${cfg.adminKey}`).update(`console.${exp}`).digest("base64url");

function hasSession(cfg: Config, req: Request): boolean {
  const raw = req.header("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [exp, sig] = raw?.split(".") ?? [];
  return !!exp && !!sig && Number(exp) > Date.now() / 1000 && safeEqual(sig, sign(cfg, exp));
}

export const isOperator = (cfg: Config, req: Request) => !cfg.adminKey || safeEqual(req.header("x-admin-key"), cfg.adminKey) || hasSession(cfg, req);

export function requireOperator(cfg: Config): RequestHandler {
  return (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (isOperator(cfg, req)) return next();
    res.status(401).json({ error: "sign in required" });
  };
}

export function sessionRouter(cfg: Config): Router {
  const r = Router();
  const attrs = `Path=/api; HttpOnly; SameSite=Strict${cfg.publicUrl.startsWith("https://") ? "; Secure" : ""}`;
  r.get("/api/session", (req, res) => { res.set("Cache-Control", "no-store").json({ signedIn: isOperator(cfg, req), needsKey: !!cfg.adminKey }); });
  r.post("/api/session", rateLimit(10), json({ limit: "4kb" }), (req, res) => {
    if (!cfg.adminKey || typeof req.body?.key !== "string" || !safeEqual(req.body.key, cfg.adminKey)) { res.status(401).json({ error: "That key is not valid." }); return; }
    const exp = String(Math.floor(Date.now() / 1000) + TTL);
    res.set("Set-Cookie", `${COOKIE}=${exp}.${sign(cfg, exp)}; Max-Age=${TTL}; ${attrs}`).json({ signedIn: true });
  });
  r.delete("/api/session", (_req, res) => { res.set("Set-Cookie", `${COOKIE}=; Max-Age=0; ${attrs}`).json({ signedIn: false }); });
  return r;
}
