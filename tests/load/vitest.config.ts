// Unit tests of the calculations: no Docker, no stack.
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["tests/load/**/*.test.ts"] } });
