import { LOCAL } from "./env.ts";

/** Locally only (D47): clear the rate-limit counters so repeated runs never hit 429. */
export default async function globalSetup() {
  if (!LOCAL) return;
  const { compose, closeDb } = await import("../e2e/stack.ts");
  try {
    await compose(
      "exec", "-T", "redis", "redis-cli", "EVAL",
      "for _,k in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('DEL', k) end", "0", "ka:rl:*",
    );
  } finally {
    await closeDb();
  }
}
