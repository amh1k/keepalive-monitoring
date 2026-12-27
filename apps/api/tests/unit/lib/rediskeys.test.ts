import { describe, expect, it } from "vitest";
import {
  chaosGapKey,
  chaosHourKey,
  chaosKey,
  emailDayKey,
  fastLaneKey,
  freedSlugKey,
  HEARTBEAT_EVENTS,
  OUTBOX_EVENTS,
  resetAddressKey,
  resetEmailDayKey,
  sessionsRevokedKey,
  connectKey,
  targetDayKey,
} from "../../../src/lib/rediskeys.js";

describe("rediskeys", () => {
  it("match the Go forms", () => {
    const d = new Date("2026-12-31T23:59:00Z");
    expect(OUTBOX_EVENTS).toBe("ka:events:outbox");
    expect(chaosKey("abc")).toBe("ka:chaos:abc");
    expect(fastLaneKey(d)).toBe("ka:fastlane:202612");
    expect(fastLaneKey(new Date("2027-01-01T00:00:00Z"))).toBe("ka:fastlane:202701");
    expect(chaosGapKey("abc")).toBe("ka:rl:chaos:abc:gap");
    expect(chaosHourKey("abc", d)).toBe(`ka:rl:chaos:abc:h:${Math.floor(d.getTime() / 3_600_000)}`);
    expect(emailDayKey(d)).toBe("ka:email:20261231");
    expect(emailDayKey(new Date("2027-02-03T01:00:00Z"))).toBe("ka:email:20270203");
  });

  it("the M5 names", () => {
    const d = new Date("2027-01-02T03:59:00Z");
    expect(HEARTBEAT_EVENTS).toBe("ka:events:heartbeat");
    expect(sessionsRevokedKey("u1")).toBe("ka:sess:revoked:u1");
    expect(resetAddressKey("tag", d)).toBe("ka:rl:reset:addr:tag:2027010203");
    expect(resetEmailDayKey(d)).toBe("ka:email:reset:20270102");
    expect(targetDayKey("u1", d)).toBe("ka:rl:target:u1:20270102");
    expect(freedSlugKey("acme")).toBe("ka:status:freed:acme");
  });

  it("a waiting request isn't where the version before write access looks", () => {
    expect(connectKey("u1", "r1")).toBe("ka:connect:choice:u1:r1");
    expect(connectKey("u1", "r1")).not.toMatch(/^ka:connect:ask:/);
  });
});
