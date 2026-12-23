import { describe, expect, it } from "vitest";
import { followUpsFor, PANEL_MODES } from "../../../src/demo/modes.js";
import { chaosSchema } from "../../../src/demo/routes.js";

describe("followUpsFor", () => {
  it("follows the table in D59 and never goes above 6", () => {
    expect(Object.fromEntries(PANEL_MODES.map((m) => [m, followUpsFor(m)]))).toEqual({
      healthy: 3, down_all: 3, "down_region:fra": 3, "down_region:iad": 3, "down_region:sin": 3,
      "slow:1500": 2, "flaky:30": 6, tls_expired: 3,
    });
    for (const m of PANEL_MODES) expect(followUpsFor(m)).toBeLessThanOrEqual(6);
  });
});

describe("chaosSchema", () => {
  it("takes a mode alone, as older clients send it, and a deploy only with the slow mode", () => {
    for (const mode of PANEL_MODES) expect(chaosSchema.parse({ mode })).toEqual({ mode, deploy: false });
    for (const mode of PANEL_MODES) expect(chaosSchema.safeParse({ mode, deploy: true }).success, mode).toBe(mode === "slow:1500");
    for (const bad of [{ mode: "slow:1500", deploy: "true" }, { mode: "slow:1500", service: "x" }, {}]) {
      expect(chaosSchema.safeParse(bad).success).toBe(false);
    }
  });
});
