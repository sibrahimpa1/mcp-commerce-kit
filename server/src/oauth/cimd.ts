/**
 * OAuth Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document).
 *
 * The client_id IS an https URL that serves the client's metadata JSON. The
 * MCP spec (2026-07-28) makes this the preferred registration method, because
 * the authorization server learns who the client is without a registration
 * call and without storing an unbounded number of DCR clients.
 *
 * Fetching a URL chosen by the caller is an SSRF vector, so this enforces
 * https, refuses private/loopback hosts (except an explicit local-dev flag),
 * caps the response size and times out quickly.
 */
export interface ClientMetadata {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
}

export const isUrlClientId = (id: string) => /^https?:\/\//.test(id);

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?|0\.0\.0\.0)/;

export async function fetchClientMetadata(
  clientId: string,
  opts: { allowInsecureLocalhost?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<ClientMetadata> {
  const url = new URL(clientId);
  const local = PRIVATE_HOST.test(url.hostname);
  if (url.protocol !== "https:" && !(opts.allowInsecureLocalhost && local)) throw new Error("client_id URL must use https");
  if (local && !opts.allowInsecureLocalhost) throw new Error("client_id URL must not point at a private address");
  if (url.hash || url.pathname === "/") throw new Error("client_id URL must have a path and no fragment");

  const res = await (opts.fetchImpl ?? fetch)(url, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`metadata fetch failed (${res.status})`);
  const text = await res.text();
  if (text.length > 16_384) throw new Error("metadata document too large");
  const doc = JSON.parse(text) as ClientMetadata;
  if (doc.client_id !== clientId) throw new Error("client_id in the document must equal its URL");
  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) throw new Error("redirect_uris missing");
  if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== "none") {
    throw new Error("only public clients are supported");
  }
  return doc;
}
