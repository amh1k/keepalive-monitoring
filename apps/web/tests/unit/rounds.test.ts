import { describe, expect, it, vi, beforeEach } from "vitest";
import type { CheckPoint, RoundRow } from "../../src/api/types";
import { buildRounds, cellState, checkMinutes, explain, roundText, scaleOf, type Round } from "../../src/components/rounds";
import { isoAt, latest, T } from "../fixtures";

const REGIONS = ["fra", "iad", "sin"];
const NAME: Record<string, string> = { fra: "Frankfurt", iad: "Virginia", sin: "Singapore" };
const city = (c: string) => NAME[c]!;
const check = (region: string, at: number, over: Partial<CheckPoint> = {}): CheckPoint => ({
  scheduledAt: isoAt(at), region, ok: true, errorClass: null, dnsMs: 1, connectMs: 2, tlsMs: 3, ttfbMs: 4, totalMs: 100,
  isAnomaly: false, isColdStart: false, ...over,
});
const bad = (region: string, at: number, errorClass = "HTTP_5XX") => check(region, at, { ok: false, errorClass });
const row = (at: number, over: Partial<RoundRow> = {}): RoundRow => ({
  scheduledAt: isoAt(at), expectedRegions: REGIONS, quorum: 2, verdict: "UP", reporting: 3, failures: 0, closedAt: isoAt(at + 2000),
  closeReason: "ALL_REPORTED", ...over,
});
const build = (checks: CheckPoint[], rows: RoundRow[], over = {}) =>
  buildRounds({ checks, latest: [], rows, regions: REGIONS, intervalS: 60, since: T - 3600_000, ...over });
const one = (checks: CheckPoint[], r?: RoundRow): Round => build(checks, r ? [r] : [])[0]!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T + 60_000);
});

describe("buildRounds", () => {
  it("matches checks and closed rounds by time, even when the times are written differently", () => {
    const rounds = build([check("fra", T + 60_000), check("fra", T), check("iad", T)], [{ ...row(T), scheduledAt: "2026-12-15T12:00:00Z" }]);
    expect(rounds.map((r) => [r.t, Object.keys(r.answers), r.row?.verdict])).toEqual([
      [T, ["fra", "iad"], "UP"],
      [T + 60_000, ["fra"], undefined],
    ]);
  });

  it("the full result adds the status code to its check", () => {
    const [r] = build([bad("fra", T)], [], { latest: [latest("fra", T, { ok: false, errorClass: "HTTP_5XX", statusCode: 503 })] });
    expect(r!.answers.fra!.statusCode).toBe(503);
  });

  it("a closed round nobody answered is shown; one whose checks are not loaded, or are too old, is not", () => {
    const silent = row(T, { reporting: 0, verdict: "UNKNOWN", closeReason: "DEADLINE" });
    expect(build([], [silent])).toHaveLength(1);
    expect(build([], [row(T)])).toHaveLength(0);
    expect(build([check("fra", T - 2 * 3600_000)], [])).toHaveLength(0);
  });

  it("marks a long break between rounds, not an ordinary one", () => {
    const rounds = build([check("fra", T - 1_200_000), check("fra", T - 60_000), check("fra", T)], []);
    expect(rounds.map((r) => r.gapBefore)).toEqual([null, 1_140_000, null]);
  });

  it("a slow schedule loads more than an hour", () => {
    expect([undefined, 30, 60, 300, 3600].map(checkMinutes)).toEqual([60, 60, 60, 180, 180]);
  });
});

describe("cellState", () => {
  it("a missing answer waits while the round is open, and is no failure when it closed", () => {
    const r = one([check("fra", T), bad("iad", T)]);
    expect(REGIONS.map((c) => cellState(r, c, true))).toEqual(["pass", "fail", "wait"]);
    expect(REGIONS.map((c) => cellState(r, c, false))).toEqual(["pass", "fail", "none"]);
  });
  it("a probe that was not available says nothing about the site", () => {
    expect(cellState(one([bad("fra", T, "PROBE_UNAVAILABLE")]), "fra", false)).toBe("none");
  });
  it("a city the round did not ask is left out", () => {
    expect(cellState(one([check("fra", T)], row(T, { expectedRegions: ["fra"] })), "sin", false)).toBe("out");
  });
});

describe("scaleOf", () => {
  const many = Array.from({ length: 20 }, (_, i) => check("fra", T - i * 60_000, { totalMs: 120 }));
  it("cuts a rare slow answer, and measures everything otherwise", () => {
    expect(scaleOf(build(many, []))).toEqual({ top: 200, cut: false });
    expect(scaleOf(build([...many, check("iad", T, { totalMs: 9000 })], []))).toEqual({ top: 400, cut: true });
  });
});

describe("words", () => {
  const say = (r: Round, open = false) => explain(r, open, city, 2);
  it("up", () => {
    const r = one(REGIONS.map((c) => check(c, T)), row(T));
    expect(say(r)).toBe("All three cities reached it.");
    expect(roundText(r, false)).toBe("12:00:00 UTC, Up, 0 of 3 failed");
  });
  it("degraded", () => {
    const r = one([check("fra", T), check("iad", T), bad("sin", T, "TCP_TIMEOUT")], row(T, { verdict: "DEGRADED", failures: 1 }));
    expect(say(r)).toBe(
      "Singapore failed, Frankfurt and Virginia passed. DNS works, but connections time out before the server answers. It takes 2 failures to count as down, so this opens no incident.",
    );
  });
  it("down", () => {
    const r = one(REGIONS.map((c) => bad(c, T)), row(T, { verdict: "DOWN", failures: 3 }));
    expect(say(r)).toBe(
      "All three cities failed. The server answers, but with 5xx errors: the application is failing. An incident opens after 2 rounds like this in a row.",
    );
    expect(roundText(r, false)).toBe("12:00:00 UTC, Down, 3 of 3 failed");
  });
  it("a city without an answer has no vote", () => {
    const r = one([check("fra", T), check("iad", T)], row(T, { reporting: 2, closeReason: "DEADLINE" }));
    expect(say(r)).toBe("Frankfurt and Virginia reached it. Singapore sent no answer, so it has no vote.");
    expect(roundText(r, false)).toBe("12:00:00 UTC, Up, 0 of 3 failed, 1 without an answer");
  });
  it("an answer that was not counted is mentioned", () => {
    expect(say(one(REGIONS.map((c) => check(c, T)), row(T, { reporting: 2 })))).toContain("One answer did not count");
  });
  it("an open round has no verdict, only what is missing", () => {
    const r = one([bad("fra", T)]);
    expect(say(r, true)).toBe("Frankfurt failed. Waiting for Virginia and Singapore.");
    expect(roundText(r, true)).toBe("12:00:00 UTC, not finished, 1 of 3 answered");
    expect(say(one(REGIONS.map((c) => check(c, T))), true)).toBe("All cities have answered. Waiting for the verdict.");
  });
});
