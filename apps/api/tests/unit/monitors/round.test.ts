import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type CommitIncident, countRound, placeIncidents } from "../../../src/monitors/round.js";
import { roundParam } from "../../../src/monitors/schemas.js";

type Verdict = Parameters<typeof countRound>[2];
type State = Parameters<typeof countRound>[0];
type Case = {
  name: string; failureThreshold: number; recoveryThreshold: number; start: State; rounds: Verdict[];
  after: (State & { effect: "open" | "resolve" | null })[];
};
// The same cases run against the evaluator in Go.
const { streak } = JSON.parse(
  readFileSync(new URL("../../../../../proto/testdata/round_rules.json", import.meta.url), "utf8")) as { streak: Case[] };

describe("countRound", () => {
  it.each(streak)("$name", ({ start, rounds, after, ...t }) => {
    let s = start;
    const seen = rounds.map((v) => {
      const next = countRound(s, t, v);
      s = next;
      return next;
    });
    expect(seen).toEqual(after);
  });
});

describe("placeIncidents", () => {
  const two = { failureThreshold: 2, recoveryThreshold: 2 };
  const none = { down: 0, up: 0 };
  const inc = (id: string, openedNow: boolean, resolvedNow: boolean): CommitIncident => ({ id, openedNow, resolvedNow });
  const place = (incidents: CommitIncident[], verdicts: Verdict[], before = none, t = two) =>
    Object.fromEntries(placeIncidents(incidents, verdicts, before, t));

  it("one round made every change of its commit, whatever the thresholds", () => {
    expect(place([inc("a", true, false)], ["DOWN"])).toEqual({ a: { opened: 0, resolved: null } });
    expect(place([inc("a", false, true)], ["DEGRADED"])).toEqual({ a: { opened: null, resolved: 0 } });
  });

  it("counts on from the rounds before the commit", () => {
    expect(place([inc("a", true, false)], ["DOWN", "DOWN"], { down: 1, up: 0 })).toEqual({ a: { opened: 0, resolved: null } });
    expect(place([inc("a", false, true)], ["UNKNOWN", "UP", "UP"], { down: 0, up: 1 })).toEqual({ a: { opened: null, resolved: 1 } });
  });

  it("one incident ends and the next begins and ends in the same commit", () => {
    const verdicts: Verdict[] = ["UP", "UP", "DOWN", "DOWN", "UP", "UP", "DOWN", "DOWN"];
    expect(place([inc("new", true, false), inc("old", false, true), inc("short", true, true)], verdicts)).toEqual({
      old: { opened: null, resolved: 1 }, short: { opened: 3, resolved: 5 }, new: { opened: 7, resolved: null },
    });
  });

  it("a threshold raised since: the last round that could have made the change", () => {
    expect(place([inc("a", true, false)], ["DOWN", "DOWN", "UP"], none, { failureThreshold: 5, recoveryThreshold: 5 }))
      .toEqual({ a: { opened: 1, resolved: null } });
  });
});

describe("the time in the path", () => {
  const ok = (scheduledAt: string) => roundParam.safeParse({ scheduledAt }).success;
  it("is what JSON makes of a date, and nothing else", () => {
    const at = new Date(1_766_675_749_283);
    expect(roundParam.parse({ scheduledAt: JSON.parse(JSON.stringify(at)) })).toEqual({ scheduledAt: at });
    for (const bad of ["", "now", "1766675749283", "2026-12-25", "2026-12-25T15:15:49Z", "2026-12-25T15:15:49.283123Z",
      "2026-12-25T15:15:49.283+05:00", "2026-02-30T00:00:00.000Z", "0000-01-01T00:00:00.000Z"]) expect(ok(bad), bad).toBe(false);
  });
});
