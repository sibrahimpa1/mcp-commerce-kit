import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { getTokens, pkce, startTestServer, type TestServer } from "./helpers.js";
import { fetchClientMetadata } from "../src/oauth/cimd.js";
import { redirectAllowed } from "../src/oauth/authServer.js";

let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s.close(); });

const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body),
});

describe("discovery", () => {
  it("answers an unauthenticated MCP call with 401 + resource_metadata", async () => {
    const res = await fetch(`${s.url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
  });
  it("publishes RFC 9728 and RFC 8414 metadata", async () => {
    const prm = await fetch(`${s.url}/.well-known/oauth-protected-resource/mcp`).then((r) => r.json());
    expect(prm.resource).toBe(s.cfg.mcpUrl);
    expect(prm.authorization_servers).toContain(s.url);
    const as = await fetch(`${s.url}/.well-known/oauth-authorization-server`).then((r) => r.json());
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.client_id_metadata_document_supported).toBe(true);
    expect(as.authorization_response_iss_parameter_supported).toBe(true);
  });
});

describe("authorization code flow", () => {
  it("issues audience-bound tokens and returns iss on the redirect", async () => {
    const { tokens, location } = await getTokens(s);
    expect(location.searchParams.get("iss")).toBe(s.url);
    expect(location.searchParams.get("state")).toBe("xyz");
    expect(tokens.access_token).toMatch(/^wat_/);
  });

  it("consent page form round-trips like a browser (only the form's own fields)", async () => {
    const s2 = await startTestServer({ OAUTH_AUTO_APPROVE: "0" });
    const reg = await fetch(`${s2.url}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:1/cb"] }) }).then((r) => r.json());
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://127.0.0.1:1/cb", code_challenge: pkce().challenge, code_challenge_method: "S256", state: "s1", resource: s2.cfg.mcpUrl });
    const html = await fetch(`${s2.url}/oauth/authorize?${q}`).then((r) => r.text());
    const fields = new URLSearchParams([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2].replace(/&amp;/g, "&")]));
    fields.set("email", "browser@x.example");
    const res = await fetch(`${s2.url}/oauth/authorize`, { method: "POST", body: fields, redirect: "manual" });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("code")).toMatch(/^wac_/);
    expect(loc.searchParams.get("state")).toBe("s1");
    await s2.close();
  });

  it("rejects a wrong PKCE verifier and burns the code", async () => {
    const reg = await fetch(`${s.url}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:1/cb"] }) }).then((r) => r.json());
    const { challenge, verifier } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://127.0.0.1:1/cb", code_challenge: challenge, code_challenge_method: "S256", resource: s.cfg.mcpUrl, login_hint: "p@x.example" });
    const code = new URL((await fetch(`${s.url}/oauth/authorize?${q}`, { redirect: "manual" })).headers.get("location")!).searchParams.get("code")!;
    const bad = await fetch(`${s.url}/oauth/token`, form({ grant_type: "authorization_code", code, code_verifier: pkce().verifier, client_id: reg.client_id, redirect_uri: "http://127.0.0.1:1/cb" }));
    expect((await bad.json()).error).toBe("invalid_grant");
    const replay = await fetch(`${s.url}/oauth/token`, form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: "http://127.0.0.1:1/cb" }));
    expect(replay.status).toBe(400);
  });

  it("refuses plain PKCE and a foreign resource", async () => {
    const reg = await fetch(`${s.url}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:1/cb"] }) }).then((r) => r.json());
    const q = (extra: Record<string, string>) => new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://127.0.0.1:1/cb", code_challenge: "x".repeat(43), code_challenge_method: "S256", login_hint: "a@b.example", ...extra });
    const plain = await fetch(`${s.url}/oauth/authorize?${q({ code_challenge_method: "plain" })}`, { redirect: "manual" });
    expect(plain.headers.get("location")).toMatch(/error=invalid_request/);
    const foreign = await fetch(`${s.url}/oauth/authorize?${q({ resource: "https://evil.example/mcp" })}`, { redirect: "manual" });
    expect(foreign.headers.get("location")).toMatch(/error=invalid_request/);
  });

  it("never redirects to an unregistered redirect_uri", async () => {
    const reg = await fetch(`${s.url}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://app.example/cb"] }) }).then((r) => r.json());
    const res = await fetch(`${s.url}/oauth/authorize?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: "https://evil.example/cb", response_type: "code" })}`, { redirect: "manual" });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("rotates refresh tokens and revokes the grant on reuse", async () => {
    const { tokens, clientId } = await getTokens(s, "rotate@x.example");
    const r1 = await fetch(`${s.url}/oauth/token`, form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })).then((r) => r.json());
    expect(r1.access_token).toBeTruthy();
    const reuse = await fetch(`${s.url}/oauth/token`, form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })).then((r) => r.json());
    expect(reuse.error_description).toMatch(/reuse/);
    const r2 = await fetch(`${s.url}/oauth/token`, form({ grant_type: "refresh_token", refresh_token: r1.refresh_token, client_id: clientId })).then((r) => r.json());
    expect(r2.error).toBe("invalid_grant");
  });

  it("allows any port on a registered loopback redirect", () => {
    expect(redirectAllowed(["http://127.0.0.1:3000/cb"], "http://127.0.0.1:55123/cb")).toBe(true);
    expect(redirectAllowed(["https://a.example/cb"], "https://a.example/other")).toBe(false);
  });
});

describe("Client ID Metadata Documents", () => {
  it("authorizes a client identified by its metadata URL", async () => {
    const meta = createServer((req, res) => {
      const port = (meta.address() as AddressInfo).port;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ client_id: `http://localhost:${port}/client.json`, client_name: "CIMD Client", redirect_uris: ["http://127.0.0.1:7777/cb"] }));
    });
    await new Promise<void>((r) => meta.listen(0, "127.0.0.1", r));
    const clientId = `http://localhost:${(meta.address() as AddressInfo).port}/client.json`;
    const { challenge } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "http://127.0.0.1:7777/cb", code_challenge: challenge, code_challenge_method: "S256", resource: s.cfg.mcpUrl, login_hint: "cimd@x.example" });
    const res = await fetch(`${s.url}/oauth/authorize?${q}`, { redirect: "manual" });
    expect(res.headers.get("location")).toMatch(/code=wac_/);
    const row = s.db.prepare("SELECT registration FROM oauth_clients WHERE client_id = ?").get(clientId) as { registration: string };
    expect(row.registration).toBe("cimd");
    meta.close();
  });

  it("refuses insecure, private or mismatched documents", async () => {
    await expect(fetchClientMetadata("http://example.com/c.json")).rejects.toThrow(/https/);
    await expect(fetchClientMetadata("https://10.0.0.5/c.json")).rejects.toThrow(/private/);
    const fake = (async () => new Response(JSON.stringify({ client_id: "https://other.example/c.json", redirect_uris: ["https://x/cb"] }))) as unknown as typeof fetch;
    await expect(fetchClientMetadata("https://good.example/c.json", { fetchImpl: fake })).rejects.toThrow(/must equal/);
  });
});
