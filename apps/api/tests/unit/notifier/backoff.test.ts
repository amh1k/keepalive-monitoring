import { describe, expect, it } from "vitest";
import { LEASE_MS, retryDelay, SEND_TIMEOUT_MS } from "../../../src/notifier/backoff.js";

describe("backoff", () => {
  it("retryDelay", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => retryDelay(n))).toEqual([
      5_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000,
    ]);
    expect(retryDelay(1, 90_000)).toBe(90_000);
    expect(retryDelay(3, 1_000)).toBe(120_000);
  });

  it("the send timeout is well inside the lease", () => {
    expect(SEND_TIMEOUT_MS * 1.5).toBeLessThan(LEASE_MS);
  });
});
