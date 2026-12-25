import { describe, expect, it } from "vitest";
import { followUpsFor, normalChecks, PANEL_MODES } from "../../../src/demo/modes.js";
import { chaosSchema } from "../../../src/demo/routes.js";

describe("followUpsFor", () => {
  it("follows the table in D59 and never goes above 6", () => {
    expect(Object.fromEntries(PANEL_MODES.map((m) => [m, followUpsFor(m)]))).toEqual({
      healthy: 3, down_all: 3, "down_region:fra": 3, "down_region:iad": 3, "down_region:sin": 3,
      "slow:1500": 6, "flaky:30": 6, tls_expired: 3,
    });
    for (const m of PANEL_MODES) expect(followUpsFor(m)).toBeLessThanOrEqual(6);
  });
});

describe("normalChecks", () => {
  const checks = (region: string, ...ms: number[]) => ms.map((total_ms) => ({ region, total_ms }));
  it("counts up to 5 before the first slow check, in the second-best city", () => {
    expect(normalChecks([])).toEqual({ normal: 0, slowSeen: false });
    expect(normalChecks(checks("fra", 90, 90, 90, 90, 90, 90))).toEqual({ normal: 0, slowSeen: false });
    expect(normalChecks([...checks("fra", 90, 90, 90, 90), ...checks("iad", 60, 60, 60), ...checks("sin", 200)])).toEqual({ normal: 3, slowSeen: false });
    expect(normalChecks([...checks("fra", 90, 90, 1590, 90, 90, 90), ...checks("iad", 60, 60, 1560, 60)])).toEqual({ normal: 2, slowSeen: true });
    const nine = Array<number>(9).fill(80);
    expect(normalChecks([...checks("fra", ...nine), ...checks("iad", ...nine, 1580)])).toEqual({ normal: 5, slowSeen: true });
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
