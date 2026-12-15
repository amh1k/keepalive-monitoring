import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/infra/**/*.test.ts"],
    testTimeout: 5 * 60_000, // first runs pull the caddy and collector images
    hookTimeout: 5 * 60_000,
  },
});
