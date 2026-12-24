import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const at = (p: string) => resolve(import.meta.dirname, p);
const shim = (name: string) => at(`src/shims/${name}.ts`);

/** What Node and its packages provide to the server, replaced for the browser. The server's own files are used as they are. */
export const alias = [
  { find: /^express$/, replacement: shim("express") },
  { find: /^stripe$/, replacement: shim("stripe") },
  { find: /^@modelcontextprotocol\/node$/, replacement: shim("mcp-node") },
  { find: /^node:sqlite$/, replacement: shim("sqlite") },
  { find: /^node:crypto$/, replacement: shim("crypto") },
  { find: /^node:(fs|path|url|async_hooks|dns|http|https|net)$/, replacement: shim("node") },
  // One copy of React: the one the console is built with.
  { find: /^(react|react-dom)(\/.*)?$/, replacement: `${at("../dashboard/node_modules")}/$1$2` },
];

/** The server uses Node's global Buffer. Give those files ours, without touching anyone else's. */
const buffer = (): Plugin => ({
  name: "server-buffer",
  enforce: "pre",
  transform: (code, id) => (id.startsWith(at("../server/src")) && /\bBuffer\./.test(code) ? { code: `import { Buffer } from ${JSON.stringify(shim("buffer"))}; ${code}`, map: null } : undefined),
});

/** Allow exactly the script inside the built invoice view. */
const viewHash = (): Plugin => ({
  name: "invoice-view-hash",
  transformIndexHtml: {
    order: "pre",
    handler(html) {
      if (!html.includes("%VIEW_HASH%")) return html;
      const scripts = [...readFileSync(at("../server/dist-ui/invoice.html"), "utf8").matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
      if (scripts.length !== 1) throw new Error("The invoice view should have one inline script");
      return html.replace("%VIEW_HASH%", `'sha256-${createHash("sha256").update(scripts[0][1]).digest("base64")}'`);
    },
  },
});

export default defineConfig({
  base: "/mcp-commerce-kit/",
  publicDir: at("../dashboard/public"),
  plugins: [react(), buffer(), viewHash()],
  resolve: { alias },
  define: { "process.env": "{}" },
  worker: { format: "es", plugins: () => [buffer()] },
  test: { include: ["test/*.test.ts"], server: { deps: { inline: true } } },
  server: { port: 5191, fs: { allow: [at("..")] } },
  build: {
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 900,
    rollupOptions: { input: { console: at("index.html"), chat: at("chat/index.html"), open: at("open/index.html") } },
  },
});
