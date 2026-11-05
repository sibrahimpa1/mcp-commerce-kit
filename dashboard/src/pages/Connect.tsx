import { useEffect, useState } from "react";
import { aud, get, post, type Overview } from "../api";
import { Card, Loading } from "../components/ui";

interface Plan { id: string; name: string; monthlyCents: number; includedCalls: number; overageCentsPerCall: number; pitch: string; features: string[] }

function Code({ children }: { children: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-lg px-3 py-2.5 pr-16 text-[12px]" style={{ background: "var(--surface-2)" }}>{children}</pre>
      <button className="absolute top-2 right-2 rounded px-2 py-0.5 text-[11px] font-medium" style={{ background: "var(--surface)", border: "1px solid var(--line)" }}
        onClick={() => { navigator.clipboard?.writeText(children); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export default function Connect() {
  const [o, setO] = useState<Overview>();
  const [plans, setPlans] = useState<Plan[]>();
  const [key, setKey] = useState<string>();
  useEffect(() => {
    get<Overview>("/api/gtm/overview").then(setO);
    get<{ plans: Plan[] }>("/api/plans").then((p) => setPlans(p.plans));
  }, []);
  if (!o || !plans) return <Loading />;
  const origin = o.mcpUrl.replace(/\/mcp$/, "");

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <Card title="1 · Discover and install" subtitle="Three doors into the same server">
        <div className="space-y-4 text-[13px]">
          <div><b className="font-medium">Claude (web, desktop): custom connector</b><p className="muted mb-1.5">Settings → Connectors → Add custom connector, then paste:</p><Code>{o.mcpUrl}</Code></div>
          <div><b className="font-medium">Claude Code: plugin marketplace</b><p className="muted mb-1.5">Installs the connector plus two skills that teach Claude the GST rules and the upgrade etiquette.</p>
            <Code>{"/plugin marketplace add sibrahimpa1/mcp-commerce-kit\n/plugin install wattle-business-tools@wattle-tools"}</Code></div>
          <div><b className="font-medium">Claude Code: just the server</b><Code>{`claude mcp add --transport http wattle ${o.mcpUrl}`}</Code></div>
          <p className="faint text-[12px]">First tool call → 401 with <code>resource_metadata</code> → OAuth 2.1 (PKCE, Client ID Metadata Document or DCR) → free account, no card.</p>
        </div>
      </Card>

      <Card title="2 · Plans" subtitle={`AUD, GST included. Billing mode: ${o.billingMode === "demo" ? "demo (no Stripe keys)" : "Stripe test mode"}`}>
        <div className="grid gap-3 sm:grid-cols-3">
          {plans.map((p) => (
            <div key={p.id} className="rounded-xl p-3.5" style={{ border: `1px solid ${p.id === "pro" ? "var(--brand)" : "var(--line)"}`, background: p.id === "pro" ? "var(--brand-soft)" : undefined }}>
              <div className="text-[13px] font-semibold">{p.name}</div>
              <div className="num mt-1 text-[22px] font-semibold">{p.monthlyCents ? aud(p.monthlyCents) : "A$0"}<span className="muted text-[12px] font-normal">/mo</span></div>
              <div className="muted mt-1 text-[12px]">{p.includedCalls.toLocaleString("en-AU")} calls{p.overageCentsPerCall ? `, then ${p.overageCentsPerCall}¢` : " (hard cap)"}</div>
              <p className="mt-2 text-[12px]">{p.pitch}</p>
            </div>
          ))}
        </div>
        <p className="faint mt-3 text-[12px]">Paywalled calls return a friendly tool result with a no-card trial offer and a one-click checkout link, so the upgrade happens inside the chat.</p>
      </Card>

      <Card className="lg:col-span-2" title="3 · Agency partner API" subtitle="Provision client sub-accounts, wholesale or referral, with a white-label connector name">
        <div className="grid gap-4 text-[13px] lg:grid-cols-2">
          <div className="space-y-2">
            <p className="muted">Mint a test partner key (stored hashed, shown once), then provision a client on Pro. Reseller clients go live with no checkout: the agency is billed wholesale.</p>
            <button className="rounded-lg px-3.5 py-2 text-[13px] font-semibold" style={{ background: "var(--brand)", color: "var(--brand-ink)" }}
              onClick={() => post<{ apiKey: string }>("/api/gtm/demo-partner", { name: "Demo Agency", model: "reseller", whiteLabelName: "Demo Agency Assistant" }).then((r) => setKey(r.apiKey))}>
              Create demo reseller key
            </button>
            {key && <Code>{key}</Code>}
          </div>
          <Code>{`curl -X POST ${origin}/partner/v1/clients \\
  -H "Authorization: Bearer ${key ?? "wpk_test_…"}" \\
  -H "Content-Type: application/json" \\
  -d '{"email":"owner@client.example","businessName":"Client Pty Ltd","plan":"pro"}'

curl ${origin}/partner/v1/statement \\
  -H "Authorization: Bearer ${key ?? "wpk_test_…"}"`}</Code>
        </div>
      </Card>
    </div>
  );
}
