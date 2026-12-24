import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * OAuth Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document).
 *
 * The client_id IS an https URL that serves the client's metadata JSON. The
 * MCP spec (2026-07-28) makes this the preferred registration method, because
 * the authorization server learns who the client is without a registration
 * call and without storing an unbounded number of DCR clients.
 *
 * Fetching a URL chosen by the caller is an SSRF vector. The address check
 * runs inside the socket's own DNS lookup, so the address that was checked is
 * the address that gets connected to (no rebinding window). Redirects are not
 * followed, the body is cut off at 16 KB, and the whole exchange has 5 seconds.
 */
export interface ClientMetadata {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
}

export const isUrlClientId = (id: string) => /^https?:\/\//.test(id);

const MAX_BYTES = 16_384;
const TIMEOUT_MS = 5000;

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["64:ff9b::", 96], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32]] as const) {
  blocked.addSubnet(net, bits, "ipv6");
}
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

/** BlockList matches IPv4-mapped IPv6 (::ffff:10.0.0.1) against the IPv4 rules. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  return v === 0 || blocked.check(ip, v === 6 ? "ipv6" : "ipv4");
}
const isLoopbackAddress = (ip: string) => loopback.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");

/** Redirect targets we are willing to send a code to: https, or http on the user's own machine. */
export function isAllowedRedirectUri(u: unknown): u is string {
  if (typeof u !== "string" || u.length > 2000) return false;
  try {
    const url = new URL(u);
    if (url.hash || url.username || url.password) return false;
    return url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
  } catch {
    return false;
  }
}

function guardedLookup(allow: (ip: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 0);
      if (!addresses.length || !addresses.every((a) => allow(a.address))) {
        return callback(new Error("client_id URL must not point at a private address"), "", 0);
      }
      if ((options as { all?: boolean }).all) (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

function download(url: URL, allow: (ip: string) => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(url, { headers: { accept: "application/json" }, lookup: guardedLookup(allow), signal: AbortSignal.timeout(TIMEOUT_MS), agent: false }, (res) => {
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new Error(`metadata fetch failed (${res.statusCode})`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BYTES) { res.destroy(); reject(new Error("metadata document too large")); return; }
        chunks.push(c);
      });
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

export async function fetchClientMetadata(
  clientId: string,
  opts: { allowInsecureLocalhost?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<ClientMetadata> {
  const url = new URL(clientId);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const local = host === "localhost" || (isIP(host) !== 0 && isLoopbackAddress(host));
  const allowLocal = !!opts.allowInsecureLocalhost && local;
  if (url.protocol !== "https:" && !allowLocal) throw new Error("client_id URL must use https");
  if (!allowLocal && (local || (isIP(host) !== 0 && isPrivateAddress(host)))) throw new Error("client_id URL must not point at a private address");
  if (url.hash || url.pathname === "/" || url.username || url.password) throw new Error("client_id URL must have a path, no fragment and no credentials");

  let text: string;
  if (opts.fetchImpl) {
    const res = await opts.fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`metadata fetch failed (${res.status})`);
    text = await res.text();
    if (text.length > MAX_BYTES) throw new Error("metadata document too large");
  } else {
    text = await download(url, (ip) => (allowLocal ? isLoopbackAddress(ip) : !isPrivateAddress(ip)));
  }
  let doc: ClientMetadata;
  try { doc = JSON.parse(text) as ClientMetadata; } catch { throw new Error("metadata is not valid JSON"); }
  if (doc?.client_id !== clientId) throw new Error("client_id in the document must equal its URL");
  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) throw new Error("redirect_uris missing");
  if (!doc.redirect_uris.every(isAllowedRedirectUri)) throw new Error("redirect_uris must be https, or http on localhost");
  if (doc.client_name !== undefined && typeof doc.client_name !== "string") throw new Error("client_name must be a string");
  if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== "none") {
    throw new Error("only public clients are supported");
  }
  return doc;
}
