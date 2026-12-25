import { describe, expect, it } from "vitest";
import { followUpsFor, PANEL_MODES } from "../../../src/demo/modes.js";

describe("followUpsFor", () => {
  it("follows the table in D59 and never goes above 6", () => {
    expect(Object.fromEntries(PANEL_MODES.map((m) => [m, followUpsFor(m)]))).toEqual({
      healthy: 3, down_all: 3, "down_region:fra": 3, "down_region:iad": 3, "down_region:sin": 3,
      "slow:1500": 2, "flaky:30": 6, tls_expired: 3,
    });
    for (const m of PANEL_MODES) expect(followUpsFor(m)).toBeLessThanOrEqual(6);
  });
});
