import { randomUUID } from "node:crypto";
import { nowIso, type DB } from "../db.js";

/** One connected client. Its access and refresh tokens live and die together. */
export type RevokeReason = "client" | "console" | "code_reused" | "refresh_reused";

export function createGrant(db: DB, accountId: string, clientId: string, scope: string): string {
  const id = `grt_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  db.prepare("INSERT INTO oauth_grants (id, account_id, client_id, scope, created_at) VALUES (?, ?, ?, ?, ?)").run(id, accountId, clientId, scope, nowIso());
  return id;
}

export function revokeGrant(db: DB, grantId: string, reason: RevokeReason): boolean {
  return db.transaction(() => {
    db.prepare("UPDATE tokens SET revoked = 1 WHERE grant_id = ?").run(grantId);
    // The first reason stays: a later replay must not hide why the grant ended.
    const r = db.prepare("UPDATE oauth_grants SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL").run(nowIso(), reason, grantId);
    return Number(r.changes) > 0;
  })();
}

/** Last use, to the minute: one write per grant per minute, not one per call. */
export function touchGrant(db: DB, grantId: string) {
  const now = nowIso();
  db.prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)").run(
    now, grantId, new Date(Date.parse(now) - 60_000).toISOString(),
  );
}
