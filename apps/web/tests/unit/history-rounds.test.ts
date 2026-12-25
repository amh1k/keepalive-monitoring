import { fromJsonString } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import type { HistoryRound } from "../../src/api/types";
import { addLiveAnswers, columnsOf, LIVE_KEEP, mergeHistory, summarize, type LiveByMonitor } from "../../src/components/historyRounds";
import { LiveUpdateSchema } from "../../src/gen/keepalive/v1/events_pb";
import { isoAt, liveJson, MID, MID2, T } from "../fixtures";

const MIN = 60_000;
const ALL = ["fra", "iad", "sin"];
const good = { fra: true, iad: true, sin: true };
const past = (at: number, regions: Record<string, boolean | null> = good): HistoryRound => ({ scheduledAt: isoAt(at), verdict: "UP", regions });
const update = (json: object) => fromJsonString(LiveUpdateSchema, JSON.stringify(json));
const msg = (region: string, at: number, ok = true, id = MID) => update(liveJson(id, region, at, "VERDICT_UP", 90, ok));
const live = (...us: ReturnType<typeof msg>[]) => us.reduce<LiveByMonitor>(addLiveAnswers, {});
const cells = (rounds: ReturnType<typeof mergeHistory>, current = ALL) => columnsOf(rounds, ALL, current).map((c) => c.cells);

describe("live answers", () => {
  it("collect by monitor and round, in any order", () => {
    const l = live(msg("sin", T + MIN), msg("fra", T, false), msg("iad", T + MIN), msg("fra", T, true, MID2));
    expect(mergeHistory(undefined, l[MID], 40)).toEqual([
      { at: T, answers: { fra: false }, closed: false },
      { at: T + MIN, answers: { iad: true, sin: true }, closed: false },
    ]);
    expect(mergeHistory(undefined, l[MID2], 40)).toHaveLength(1);
  });

  it("the same answer twice changes nothing, and the first answer stands as in the database", () => {
    const l = live(msg("fra", T));
    expect(addLiveAnswers(l, msg("fra", T))).toBe(l);
    expect(addLiveAnswers(l, msg("fra", T, false))).toBe(l);
  });

  it("a message changes only its own monitor and round", () => {
    const a = live(msg("fra", T), msg("fra", T + MIN), msg("fra", T, true, MID2));
    const b = addLiveAnswers(a, msg("iad", T + MIN));
    expect(b[MID2]).toBe(a[MID2]);
    expect(b[MID]!.get(T)).toBe(a[MID]!.get(T));
    expect(a[MID]!.get(T + MIN)).toEqual({ fra: true });
  });

  it("a message without results changes nothing", () => {
    const l = live(msg("fra", T));
    expect(addLiveAnswers(l, update({ monitorId: MID, verdict: "VERDICT_UP" }))).toBe(l);
  });

  it("only the newest rounds are kept", () => {
    const l = live(...Array.from({ length: LIVE_KEEP + 5 }, (_, i) => msg("fra", T + i * MIN)));
    expect([...l[MID]!.keys()].sort()).toEqual(Array.from({ length: LIVE_KEEP }, (_, i) => T + (i + 5) * MIN));
  });
});

describe("history and live answers together", () => {
  it("a round in both shows once", () => {
    const rounds = mergeHistory([past(T - MIN), past(T)], live(msg("fra", T), msg("fra", T + MIN))[MID], 40);
    expect(rounds.map((r) => r.at)).toEqual([T - MIN, T, T + MIN]);
    expect(rounds[1]).toEqual({ at: T, answers: good, closed: true });
  });

  it("a refetch that started before an answer does not lose it", () => {
    const l = live(msg("fra", T), msg("iad", T), msg("sin", T));
    expect(cells(mergeHistory([past(T - MIN)], l[MID], 40))).toEqual(["ppp", "ppp"]);
  });

  it("a late answer goes to its own round", () => {
    const l = live(msg("fra", T + MIN), msg("sin", T, false));
    expect(cells(mergeHistory([past(T - MIN), past(T, { fra: true, iad: true, sin: null })], l[MID], 40))).toEqual(["ppp", "ppf", "pww"]);
  });

  it("an answer for a round older than the history is left out", () => {
    const l = live(msg("sin", T - 5 * MIN));
    expect(mergeHistory([past(T - MIN), past(T)], l[MID], 40).map((r) => r.at)).toEqual([T - MIN, T]);
  });

  it("keeps the newest rounds up to the limit", () => {
    const h = Array.from({ length: 40 }, (_, i) => past(T + i * MIN));
    const rounds = mergeHistory(h, live(msg("fra", T + 40 * MIN))[MID], 40);
    expect(rounds).toHaveLength(40);
    expect(rounds[0]!.at).toBe(T + MIN);
    expect(rounds.at(-1)!.at).toBe(T + 40 * MIN);
  });

  it("nothing at all is an empty list", () => expect(mergeHistory(undefined, undefined, 40)).toEqual([]));
});

describe("squares", () => {
  it("only a closed round says a city did not answer; an open one is still waiting", () => {
    const rounds = mergeHistory([past(T - MIN), past(T, { fra: true, iad: false, sin: null })], live(msg("fra", T + MIN))[MID], 40);
    expect(cells(rounds)).toEqual(["ppp", "pfs", "pww"]);
  });

  it("a city this monitor is not checked from has no square", () => {
    expect(cells(mergeHistory([past(T, { fra: true, sin: true })], undefined, 40), ["fra", "sin"])).toEqual(["p_p"]);
  });

  it("a city that was added or removed has no square in the rounds without it", () => {
    const rounds = mergeHistory([past(T, { fra: true, iad: true }), past(T + MIN), past(T + 2 * MIN, { fra: true, sin: true })], undefined, 40);
    expect(cells(rounds, ["fra", "sin"])).toEqual(["pp_", "ppp", "p_p"]);
  });

  it("a city that was asked and never answered is silent, from the first round on", () => {
    expect(cells(mergeHistory([past(T, { fra: true, sin: null }), past(T + MIN, { fra: true, sin: null })], undefined, 40), ["fra", "sin"])).toEqual(["p_s", "p_s"]);
  });
});

describe("the summary", () => {
  const say = (rounds: ReturnType<typeof mergeHistory>, current = ALL) => summarize(columnsOf(rounds, ALL, current), 40);

  it("counts good rounds, failed answers and missing answers", () => {
    const h = Array.from({ length: 40 }, (_, i) => past(T + i * MIN, i < 3 ? { ...good, sin: false } : good));
    expect(say(mergeHistory(h, undefined, 41))).toBe("Last 40 rounds: 37 good, 3 with a failed answer.");
    h[9] = past(T + 9 * MIN, { fra: true, iad: true, sin: null });
    expect(say(mergeHistory(h, undefined, 41))).toBe("Last 40 rounds: 36 good, 3 with a failed answer, 1 with a missing answer.");
  });

  it("does not count a round that is still waiting for answers", () => {
    const h = [past(T - MIN), past(T)];
    expect(say(mergeHistory(h, live(msg("fra", T + MIN, false))[MID], 41))).toBe("Last 2 rounds: all good.");
    const whole = live(msg("fra", T + MIN), msg("iad", T + MIN), msg("sin", T + MIN));
    expect(say(mergeHistory(h, whole[MID], 41))).toBe("Last 3 rounds: all good.");
  });

  it("speaks of one round, and of none", () => {
    expect(say(mergeHistory([past(T)], undefined, 41))).toBe("Last round: good.");
    expect(say(mergeHistory([past(T, { ...good, fra: false })], undefined, 41))).toBe("Last round: 1 with a failed answer.");
    expect(say([])).toBe("No finished rounds in the last two days.");
  });
});
