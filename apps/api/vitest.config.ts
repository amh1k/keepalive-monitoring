import { defineConfig } from "vitest/config";

// No global setup file: integration test files import tests/integration/setup.ts themselves.
export default defineConfig({
  test: {
    environment: "node",
    // The first test in a file pays for bcrypt (cost 12) and the first Prisma connection: 5 s is missed on a
    // busy machine. Matches the web suite's limit.
    testTimeout: 15_000,
  },
});
