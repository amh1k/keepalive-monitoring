// The counting, on small inputs worked out by hand. Every case fails if the number it is about breaks.
import { describe, expect, it } from "vitest";
import { analyze, assignSlots, jitterMs, median, METRICS, percentile, slotAt, slotsBetween } from "./analyze.ts";
import { summarize, toMarkdown } from "./summary.ts";
import type { Check, Incident, Monitor, Raw, Result, Round, RunFile, Times } from "./types.ts";

const T = Date.parse("2026-01-01T00:00:00Z"); // a multiple of 30 s and 60 s
const s = (n: number) => T + n * 1000;
const REGIONS = ["fra", "iad", "sin"];

// Slots of a at 5, 35, 65, 95 s and of b at 10, 70 s.
const a: Monitor = { id: "a", host: "h0001", intervalS: 30, broken: true, path: "/w/a", jitterMs: 5_000 };
const b: Monitor = { id: "b", host: "h0002", intervalS: 60, broken: false, path: "/w/b", jitterMs: 10_000 };

const round = (m: Monitor, slot: number, sent: number, verdict = "UP", more: Partial<Round> = {}): Round => ({
  monitorId: m.id, slot: s(slot), dispatchedAt: s(sent), deadlineAt: s(sent + 40), verdict, reporting: 3,
  failures: verdict === "DOWN" ? 3 : 0, closedAt: s(sent + 1), reason: "ALL_REPORTED", ...more,
});
const result = (m: Monitor, slot: number, sent: number, region: string, more: Partial<Result> = {}): Result => ({
  monitorId: m.id, slot: s(slot), region, source: "PROBE", startedAt: s(sent) + 3, receivedAt: s(sent) + 500, ok: true, status: 200,
  errorClass: null, errorDetail: null, late: false, unhealthy: false, ...more,
});
let seq = 0;
const check = (m: Monitor, at: number, region: string): Check => ({ seq: ++seq, at: s(at) + 5, host: m.host, region, mode: "up", latencyMs: 80, status: 200 });

/** Two monitors, 6 slots from 0 to 100 s, dispatched at 20, 40, 80 and 100 s, everything in order. */
function clean(): { raw: Raw; times: Times } {
  const sent: [Monitor, number, number, string?][] = [[a, 5, 20], [b, 10, 20], [a, 35, 40, "DOWN"], [a, 65, 80, "DOWN"], [b, 70, 80], [a, 95, 100]];
  return {
    raw: {
      monitors: [a, b],
      rounds: sent.map(([m, slot, at, v]) => round(m, slot, at, v)),
      results: sent.flatMap(([m, slot, at, v]) => REGIONS.map((r) => result(m, slot, at, r, { ok: v !== "DOWN" }))),
      checks: sent.flatMap(([m, , at]) => REGIONS.map((r) => check(m, at, r))),
      incidents: [{ id: "i1", monitorId: "a", firstFailureAt: s(35), openedAt: s(81), resolvedAt: s(101), status: "RESOLVED" }],
      outbox: ["DOWN", "RECOVERED"].map((event, n) => ({
        id: `o${n}`, key: `inc:i1:${event}:0:c`, incidentId: "i1", event, status: "DELIVERED", attempts: 1,
        createdAt: s(n ? 101 : 81), deliveredAt: s(n ? 102 : 82), lastError: null,
      })),
      deliveries: [],
      hooks: ["DOWN", "RECOVERED"].map((event, n) => ({
        path: "/w/a", at: s(n ? 101 : 81) + 250, status: 200, event, key: `inc:i1:${event}:0:c`, abandoned: false,
      })),
      locks: [{ at: s(-5), kind: "scheduler", holder: "scheduler-a/1" }, { at: s(-5), kind: "evaluator", holder: "evaluator-a/2" }],
      backlog: [], steps: [], systemEvents: [], leaderLog: [],
    },
    times: { startedAt: s(-60), readyAt: s(0), outageStart: s(33), faultAt: s(50), faultRemovedAt: null, outageEnd: s(85), windowEnd: s(100), finishedAt: s(130) },
  };
}
const metrics = (raw: Raw, times: Times) => analyze(raw, times)!.metrics;

describe("slots", () => {
  it("hashes ids as the scheduler does", () => {
    // From services/scheduler Jitter (Go).
    expect(jitterMs("00000000-0000-4000-8000-000000000001", 60)).toBe(4098);
    expect(jitterMs("7b0c1c1e-8f7d-4b7a-9f4e-3a1f0f3f9a52", 30)).toBe(11227);
  });
  it("finds a monitor's slots", () => {
    expect(slotAt(a, s(34.999))).toBe(s(5));
    expect(slotAt(a, s(35))).toBe(s(35));
    expect(slotsBetween(a, s(5), s(65))).toEqual([s(5), s(35), s(65)]);
    expect(slotsBetween(b, s(11), s(69))).toEqual([]);
  });
});

describe("percentiles", () => {
  it("medians and nearest ranks", () => {
    expect(median([])).toBeNull();
    expect(median([9, 1, 5])).toBe(5);
    expect(median([1, 10, 2, 3])).toBe(2.5);
    const hundred = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(percentile(hundred, 99)).toBe(99);
    expect(percentile([1, 2, 30], 99)).toBe(30);
    expect(percentile([7], 50)).toBe(7);
  });
});

describe("a clean run", () => {
  it("has nothing to complain about", () => {
    const { raw, times } = clean();
    const m = metrics(raw, times);
    expect(m).toMatchObject({
      slots: 6, missed: 0, notClosed: 0, late: 0, unknown: 0, under3: 0, duplicateChecks: 0, missingChecks: 0, doubleVotes: 0,
      missingIncidents: 0, extraIncidents: 0, earlyIncidents: 0, falseIncidents: 0, openAtEnd: 0, detectOverLimit: 0,
      alertsExpected: 2, alertsLost: 0, alertsRepeated: 0, alertsTwoKeys: 0, alertsOutOfOrder: 0, alertsFalse: 0, outboxOpen: 0,
    });
    // Delays 15, 10, 5, 15, 10, 5 s.
    expect([m.driftMedianS, m.driftP99S, m.driftMaxS]).toEqual([10, 15, 15]);
    expect([m.detectMedianS, m.confirmMaxS, m.resolveMaxS, m.alertMaxS]).toEqual([48, 46, 16, 0.25]);
    expect([m.detect30MaxS, m.detect60MaxS]).toEqual([48, null]);
    expect(m.verdictP99S).toBe(0.5);
    expect(m.longestCheckGapS).toBe(40);
    // From the fault at 50 s: the tick at 80 s and its rounds. No leader changed, nothing was removed.
    expect([m.firstCheckS, m.firstRoundS, m.schedulerLeaderS, m.firstCheckAfterS]).toEqual([30.005, 31, null, null]);
  });
  it("defines every number it reports, and only those", () => {
    const { raw, times } = clean();
    expect(Object.keys(metrics(raw, times)).sort()).toEqual(METRICS.map((d) => d.key).sort());
  });
  it("has no numbers when the outage never began", () => {
    const { raw, times } = clean();
    expect(analyze(raw, { ...times, outageStart: null })).toBeNull();
  });
});

describe("rounds", () => {
  it("counts a missed slot, and none outside the window", () => {
    const { raw, times } = clean();
    raw.rounds = raw.rounds.filter((r) => !(r.monitorId === "a" && r.slot === s(65)));
    raw.results = raw.results.filter((r) => !(r.monitorId === "a" && r.slot === s(65)));
    raw.checks = raw.checks.filter((c) => !(c.host === "h0001" && c.at === s(80) + 5));
    expect(metrics(raw, times)).toMatchObject({ slots: 6, missed: 1, missingChecks: 3 });
    expect(analyze(raw, times)!.details.missedSlots).toEqual([{ host: "h0001", slot: "2026-01-01T00:01:05.000Z" }]);
    expect(metrics(raw, { ...times, windowEnd: s(64) })).toMatchObject({ slots: 3, missed: 0 });
  });
  it("counts a round as late above 21 s, not at 21 s", () => {
    const { raw, times } = clean();
    raw.rounds[0]!.dispatchedAt = s(26);
    expect(metrics(raw, times)).toMatchObject({ late: 0, driftMaxS: 21 });
    raw.rounds[0]!.dispatchedAt = s(26) + 1;
    expect(metrics(raw, times)).toMatchObject({ late: 1, driftMaxS: 21.001 });
  });
  it("counts UNKNOWN, incomplete and open rounds", () => {
    const { raw, times } = clean();
    Object.assign(raw.rounds[0]!, { verdict: "UNKNOWN", reporting: 1 });
    Object.assign(raw.rounds[1]!, { reporting: 2 });
    Object.assign(raw.rounds[5]!, { verdict: null, reporting: null, failures: null, closedAt: null });
    expect(metrics(raw, times)).toMatchObject({ unknown: 1, under3: 2, notClosed: 1, missed: 0 });
  });
  it("sees a round that counted a vote twice", () => {
    const { raw, times } = clean();
    // Only two results came in on time, but the round says three.
    raw.results.find((r) => r.monitorId === "b" && r.slot === s(10) && r.region === "sin")!.late = true;
    expect(metrics(raw, times)).toMatchObject({ doubleVotes: 1 });
    raw.rounds.find((r) => r.monitorId === "b" && r.slot === s(10))!.reporting = 2;
    expect(metrics(raw, times)).toMatchObject({ doubleVotes: 0, under3: 1 });
  });
});

describe("checks at the fleet", () => {
  it("counts a slot sent again by the next leader", () => {
    const { raw, times } = clean();
    raw.checks.push(check(a, 47, "fra"), check(a, 47, "iad"), check(b, 47, "fra"));
    expect(metrics(raw, times)).toMatchObject({ duplicateChecks: 3, missingChecks: 0 });
  });
  it("does not call the next slot a repeat", () => {
    const own = [check(a, 40, "fra"), check(a, 80, "fra")];
    const got = assignSlots(own, [result(a, 35, 40, "fra"), result(a, 65, 80, "fra")], [], [a]);
    expect(got.map((c) => [c.slot, c.matched])).toEqual([[s(35), true], [s(65), true]]);
  });
  it("gives a check that a frozen probe held back to the slot it was sent for", () => {
    // Slot 35 was sent at 40 but reached the fleet at 66, after slot 65 had begun; slot 65 went out at 80.
    const results = [result(a, 35, 40, "sin", { source: "PROBE_UNAVAILABLE", ok: false }), result(a, 65, 80, "sin")];
    const rounds = [round(a, 35, 40), round(a, 65, 80)];
    expect(assignSlots([check(a, 66, "sin"), check(a, 80, "sin")], results, rounds, [a]).map((c) => c.slot)).toEqual([s(35), s(65)]);
  });
  it("gives a check of a killed leader to its slot when the round was sent again later", () => {
    // Slot 65 went out at 66 and, after the kill, again at 70: only the second one has a result.
    const results = [result(a, 35, 40, "fra"), result(a, 65, 70, "fra")];
    const rounds = [round(a, 35, 40), round(a, 65, 70)];
    expect(assignSlots([check(a, 40, "fra"), check(a, 66, "fra"), check(a, 70, "fra")], results, rounds, [a]).map((c) => c.slot))
      .toEqual([s(35), s(65), s(65)]);
  });
});

describe("incidents", () => {
  const extra = (i: Partial<Incident>): Incident => ({ id: "x", monitorId: "a", firstFailureAt: s(90), openedAt: s(95), resolvedAt: s(99), status: "RESOLVED", ...i });
  it("counts missing, second, false and open ones", () => {
    const { raw, times } = clean();
    raw.incidents.push(extra({ id: "i2" }), extra({ id: "i3", monitorId: "b", resolvedAt: null, status: "OPEN" }));
    expect(metrics(raw, times)).toMatchObject({ missingIncidents: 0, extraIncidents: 1, falseIncidents: 1, openAtEnd: 1 });
    raw.incidents = [];
    expect(metrics(raw, times)).toMatchObject({ missingIncidents: 1, detectMedianS: null, alertsExpected: 0 });
  });
  it("notices an incident opened after one DOWN round, and a late one", () => {
    const { raw, times } = clean();
    raw.rounds.find((r) => r.slot === s(35))!.verdict = "UNKNOWN";
    raw.incidents[0]!.openedAt = s(33 + 90) + 1; // the limit for 30 s is 90 s
    expect(metrics(raw, times)).toMatchObject({ earlyIncidents: 1, detectOverLimit: 1 });
  });
});

describe("alerts", () => {
  it("counts a lost one; a refused request does not deliver it", () => {
    const { raw, times } = clean();
    raw.hooks[0]!.status = 500;
    raw.outbox[0]!.status = "PENDING";
    expect(metrics(raw, times)).toMatchObject({ alertsExpected: 2, alertsLost: 1, outboxOpen: 1 });
  });
  it("tells the same key twice from a second key", () => {
    const { raw, times } = clean();
    raw.hooks.push({ ...raw.hooks[0]!, at: s(82) });
    expect(metrics(raw, times)).toMatchObject({ alertsRepeated: 1, alertsTwoKeys: 0 });
    raw.hooks[2]!.key = "inc:i1:DOWN:1:c";
    expect(metrics(raw, times)).toMatchObject({ alertsRepeated: 0, alertsTwoKeys: 1 });
  });
  it("notices a DOWN after the RECOVERED and an alert for a healthy monitor", () => {
    const { raw, times } = clean();
    raw.hooks[0]!.at = s(110);
    raw.hooks.push({ ...raw.hooks[1]!, path: "/w/b", key: "other" });
    expect(metrics(raw, times)).toMatchObject({ alertsOutOfOrder: 1, alertsFalse: 1, alertsLost: 0 });
  });
});

describe("recovery", () => {
  it("takes the next holder of the lock, not the old one or a gap in the polling", () => {
    const { raw, times } = clean();
    raw.locks.push(
      { at: s(50.2), kind: "scheduler", holder: "?" }, { at: s(50.4), kind: "scheduler", holder: "scheduler-a/1" },
      { at: s(50.6), kind: "scheduler", holder: null }, { at: s(51.5), kind: "scheduler", holder: "scheduler-b/9" },
    );
    expect(metrics(raw, { ...times, faultRemovedAt: s(51) })).toMatchObject({ schedulerLeaderS: 1.5, schedulerLeaderAfterS: 0.5, evaluatorLeaderS: null });
    // Back before the removal: that number doesn't apply.
    expect(metrics(raw, { ...times, faultRemovedAt: s(60) })).toMatchObject({ schedulerLeaderS: 1.5, schedulerLeaderAfterS: null });
  });
  it("ends a backlog at the first sample after the last one behind", () => {
    const { raw, times } = clean();
    const lag = (at: number, lagS: number | null) => ({ at: s(at), lagS, pending: 0, entries: 0 });
    raw.backlog = [lag(40, 9), lag(51, 1), lag(52, 5), lag(53, 0), lag(54, 3), lag(55, null), lag(56, 1)];
    expect(metrics(raw, { ...times, faultRemovedAt: s(53) })).toMatchObject({ backlogMaxS: 5, backlogNormalS: 6, backlogNormalAfterS: 3 });
    raw.backlog = [lag(51, 1)];
    expect(metrics(raw, times)).toMatchObject({ backlogMaxS: 1, backlogNormalS: null });
  });
});

it("puts the timeline in order, with seconds from the fault", () => {
  const { raw, times } = clean();
  const { timeline } = analyze(raw, times)!;
  expect(timeline.map((e) => e.at)).toEqual(timeline.map((e) => e.at).toSorted((x, y) => x - y));
  expect(timeline.find((e) => e.kind === "incident-opened")).toMatchObject({ host: "h0001", sinceFaultS: 31 });
  expect(timeline.filter((e) => e.kind === "check")).toHaveLength(18);
});

describe("summary", () => {
  const file = (id: string, label: string, status: RunFile["status"], change: (r: Raw) => void = () => {}): RunFile => {
    const { raw, times } = clean();
    change(raw);
    return {
      schema: 1, id, scenario: label.split(" ")[0]!, label, status, error: status === "aborted" ? "stopped" : null, settings: {},
      build: { commit: "0123456789abc", dirty: true, images: {} }, environment: {}, times, raw, analysis: null, logs: {},
    };
  };
  const late = (seconds: number) => (r: Raw) => void (r.rounds[0]!.dispatchedAt = s(5 + seconds));
  const files = [
    file("k1", "kill", "complete", late(22)), file("k2", "kill", "complete", late(40)), file("k3", "kill", "limit", late(25)),
    file("k4", "kill", "aborted", late(400)), file("k5", "kill fault+25s", "complete"), file("b1", "baseline", "complete"),
  ];
  const sum = summarize(files, ["baseline", "kill"]);

  it("takes median and worst over the measured runs and reports the others", () => {
    expect(sum.scenarios.map((x) => [x.label, x.measured, x.notMeasured])).toEqual([["baseline", 1, 0], ["kill", 3, 1], ["kill fault+25s", 1, 0]]);
    expect(sum.scenarios[1]!.metrics.driftMaxS).toEqual({ median: 25, worst: 40, n: 3 });
    expect(sum.scenarios[1]!.metrics.schedulerLeaderS).toEqual({ median: null, worst: null, n: 0 });
    expect(sum.runs.find((r) => r.id === "k4")).toMatchObject({ status: "aborted", measured: false, error: "stopped" });
  });
  it("calls fewer rounds the worse end", () => {
    const two = summarize([file("x", "kill", "complete"), { ...file("y", "kill", "complete"), times: { ...clean().times, windowEnd: s(64) } }], []);
    expect(two.scenarios[0]!.metrics.slots).toEqual({ median: 4.5, worst: 3, n: 2 });
  });
  it("prints the baseline next to each scenario and every run", () => {
    const md = toMarkdown(sum);
    expect(md).toContain("| kill | 3 | 1 |");
    expect(md).toContain("| Dispatch delay, longest | 25.00 s | 40.00 s | 15.00 s | 15.00 s |");
    expect(md).toContain("| k4 | aborted | 012345678+changes |");
  });
});
