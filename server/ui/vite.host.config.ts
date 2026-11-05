import { defineConfig } from "vite";
import { resolve } from "node:path";

// Dev-only reference host for the MCP App, served at /dev/app-host/ in demo mode.
export default defineConfig({
  root: resolve(__dirname, "host"),
  base: "/dev/app-host/",
  build: { outDir: resolve(__dirname, "../dist-host"), emptyOutDir: true },
});
