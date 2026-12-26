import { describe, expect, it } from "vitest";
import { publicStatus } from "../../../src/alerts/status.js";

const at = new Date("2026-12-26T10:00:00.000Z");

describe("publicStatus", () => {
  it("a row that was marked done without a send is SKIPPED, with the reason and no delivery time", () => {
    for (const reason of ["demo feed off", "channel disabled", "email not verified", "already recovered"]) {
      expect(publicStatus({ status: "DELIVERED", last_error: `skipped: ${reason}`, delivered_at: at }))
        .toEqual({ status: "SKIPPED", skipReason: reason, lastError: null, deliveredAt: null });
    }
  });

  it("a row skipped because it had been delivered before stays DELIVERED", () => {
    expect(publicStatus({ status: "DELIVERED", last_error: "skipped: already delivered", delivered_at: at }))
      .toEqual({ status: "DELIVERED", skipReason: null, lastError: null, deliveredAt: at.toISOString() });
  });

  it("every other row keeps its status, error and time", () => {
    expect(publicStatus({ status: "DELIVERED", last_error: null, delivered_at: at }))
      .toEqual({ status: "DELIVERED", skipReason: null, lastError: null, deliveredAt: at.toISOString() });
    // A receiver's own words never make a failed alert look skipped.
    for (const [status, last_error] of [["PENDING", null], ["PENDING", "HTTP 503"], ["SENDING", "HTTP 503"], ["FAILED", "skipped: no"]] as const) {
      expect(publicStatus({ status, last_error, delivered_at: null })).toEqual({ status, skipReason: null, lastError: last_error, deliveredAt: null });
    }
  });
});
