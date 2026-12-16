import { defineConfig } from "vitest/config";

// No global setup file: integration test files import tests/integration/setup.ts themselves.
export default defineConfig({
  test: {
    environment: "node",
  },
});
