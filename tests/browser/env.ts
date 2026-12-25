// Env knobs shared by the browser tests: point them at production with KA_BROWSER_BASE_URL.
export const BASE_URL = (process.env.KA_BROWSER_BASE_URL || "http://localhost:4173").replace(/\/+$/, "");
export const TARGET = process.env.KA_BROWSER_TARGET || "http://target/";

/** True when the tests run against the local stack, where setup and cleanup may touch Redis and Postgres. */
export const LOCAL = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(BASE_URL).hostname);

/** Delete the test's guest afterwards: only locally, and not when KA_BROWSER_SKIP_CLEANUP=1 (Nightly). */
export const CLEANUP = LOCAL && process.env.KA_BROWSER_SKIP_CLEANUP !== "1";
