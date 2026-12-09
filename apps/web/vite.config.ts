import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

const api = process.env.COUNTERPOINT_API ?? "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    assetsDir: "_app", // public/assets holds the landing page design kit
    rollupOptions: { input: { index: resolve(__dirname, "index.html"), app: resolve(__dirname, "app.html"), notfound: resolve(__dirname, "404.html") } },
  },
  server: {
    proxy: { "/v1/ws": { target: api.replace(/^http/, "ws"), ws: true }, "/v1": api },
  },
});
