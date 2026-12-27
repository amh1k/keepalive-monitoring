// Unit tests of the analysis: no Docker, no stack.
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["tests/chaos/**/*.test.ts"] } });
