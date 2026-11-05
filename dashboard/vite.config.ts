import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";

const api = process.env.API_URL ?? "http://localhost:8787";
export default defineConfig({
  plugins: [react(), tailwind()],
  build: { rollupOptions: { output: { manualChunks: { charts: ["recharts"], react: ["react", "react-dom"] } } } },
  server: { port: 5190, proxy: { "/api": api, "/billing": api, "/oauth": api, "/partner": api } },
});
