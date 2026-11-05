import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { resolve } from "node:path";

// Builds the MCP App view into ONE self-contained HTML file (scripts and
// styles inlined), which the server returns as a ui:// resource. Hosts render
// it in a sandboxed iframe with no network access, so nothing may be external.
export default defineConfig({
  root: resolve(__dirname, "invoice"),
  plugins: [viteSingleFile()],
  build: {
    outDir: resolve(__dirname, "../dist-ui"),
    emptyOutDir: true,
    rollupOptions: { input: resolve(__dirname, "invoice/invoice.html") },
  },
});
