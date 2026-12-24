import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const api = process.env.API_URL ?? "http://localhost:8787";
export default defineConfig({
  plugins: [react()],
  // The content security policy allows fonts from this origin only, so none may be inlined.
  build: { assetsInlineLimit: 0 },
  server: { port: 5190, proxy: { "/api": api, "/billing": api, "/oauth": api, "/partner": api } },
});
