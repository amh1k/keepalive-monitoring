import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { securityHeaders } from "./headers.ts";

// The web always calls the API cross-origin through VITE_API_URL, in dev too: no proxy (D24).
export default defineConfig({
  plugins: [react(), securityHeaders()],
  build: {
    // The Content-Security-Policy allows no data: addresses, so small fonts and images stay files.
    assetsInlineLimit: 0,
    // The polyfill fetches scripts, which connect-src refuses. Browsers without preloading still load them.
    modulePreload: { polyfill: false },
  },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  test: {
    environment: "jsdom",
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/unit/**/*.test.{ts,tsx}"],
    testTimeout: 15_000,
    css: { modules: { classNameStrategy: "non-scoped" } },
  },
});
