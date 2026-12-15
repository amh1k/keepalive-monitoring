// Imported by every integration test file. The tests skip when the URLs are unset;
// KA_REQUIRE_DB=1 makes them fail instead.
import { describe } from "vitest";

export const env = {
  ownerUrl: process.env.KA_TEST_DATABASE_URL,
  apiUrl: process.env.KA_TEST_API_DATABASE_URL,
  redisUrl: process.env.KA_TEST_REDIS_URL,
};

export const haveDb = Boolean(env.ownerUrl && env.apiUrl && env.redisUrl);

if (!haveDb && process.env.KA_REQUIRE_DB === "1") {
  throw new Error(
    "KA_REQUIRE_DB=1 but KA_TEST_DATABASE_URL, KA_TEST_API_DATABASE_URL or KA_TEST_REDIS_URL is unset",
  );
}

/** describe() that skips when the test database and Redis are not configured. */
export const describeDb = haveDb ? describe : describe.skip;
