import { describe, expect, it } from "vitest";
import { TokenBucket } from "../../../src/notifier/limiter.js";

describe("TokenBucket", () => {
  it("allows the capacity, then says how long to wait, then refills", () => {
    let t = 0;
    const b = new TokenBucket(25, 60_000, () => t);
    for (let i = 0; i < 25; i++) expect(b.take().ok).toBe(true);
    const r = b.take();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.waitMs).toBe(2400);
    t += 2400;
    expect(b.take().ok).toBe(true);
    t += 60_000;
    for (let i = 0; i < 25; i++) expect(b.take().ok).toBe(true);
    expect(b.take().ok).toBe(false);
  });
});
