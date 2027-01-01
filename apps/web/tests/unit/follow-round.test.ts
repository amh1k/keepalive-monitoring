import { describe, expect, it } from "vitest";
import cases from "../../../../pkg/checks/testdata/breaks.json";
import type { RoundResult } from "../../src/api/types";
import { BREAKS, simulate } from "../../src/follow/breaks";
import { laneOf, lanesOf, paceOf, segOf, stepState, STEPS, type FollowMonitor, type Subject } from "../../src/follow/round";
import { SAMPLE } from "../../src/follow/sample";
import { spanOf } from "../../src/follow/usePlayer";
import { factsOf, noteOf, sentences } from "../../src/follow/words";

const CODES = SAMPLE.round.expectedRegions;
const city = (c: string) => ({ fra: "Frankfurt", iad: "Virginia", sin: "Singapore" })[c] ?? c;
const state = (s: Subject, step: (typeof STEPS)[number], region = "fra") => stepState(s, step, laneOf(s, region));
const own = (result: Partial<RoundResult>, monitor: Partial<FollowMonitor> = {}): Subject => ({
  kind: "own",
  monitor: { ...SAMPLE.monitor, target: "https://shop.example.com/", ...monitor },
  round: { ...SAMPLE.round, results: [{ ...SAMPLE.round.results[0]!, region: "fra", ...result }] },
});

describe("lanes", () => {
  it("puts the phases end to end, and gives the body what is left of the total", () => {
    for (const l of lanesOf(SAMPLE)) {
      const r = l.result!;
      expect(l.segs.map((x) => x.step)).toEqual(["dns", "tcp", "tls", "request", "body"]);
      expect(segOf(l, "body")!.ms).toBe(r.totalMs! - r.dnsMs! - r.connectMs! - r.tlsMs! - r.ttfbMs!);
      expect(l.segs.reduce((n, x) => n + x.ms, 0)).toBe(r.totalMs);
      expect(l.total + l.other).toBe(l.window);
    }
  });

  it("gives a failed check's remaining time to the step that never finished", () => {
    const l = laneOf(own({ ok: false, errorClass: "TCP_TIMEOUT", dnsMs: 8, connectMs: null, tlsMs: null, ttfbMs: null, totalMs: 10_001 }), "fra");
    expect(l.segs).toEqual([
      { step: "dns", start: 0, ms: 8, failed: false },
      { step: "tcp", start: 8, ms: 9993, failed: true },
    ]);
  });

  it("says why a step is missing", () => {
    const why = (s: Subject, step: "dns" | "tls" | "request", region = "fra") => {
      const x = state(s, step, region);
      return x.is === "skipped" ? x.why : x.is;
    };
    expect(why(own({}), "dns", "sin")).toMatch(/sent no answer/);
    expect(why(own({ errorClass: "PROBE_UNAVAILABLE", ok: false }), "dns")).toMatch(/has no vote/);
    expect(why(own({ dnsMs: 0 }, { target: "https://203.0.113.9/" }), "dns")).toMatch(/is an IP address/);
    expect(why(own({ tlsMs: null }, { target: "http://shop.example.com/" }), "tls")).toMatch(/doesn't use TLS/);
    expect(why(own({ tlsMs: null, ttfbMs: null, totalMs: 20 }, { type: "TCP", target: "shop.example.com:5432" }), "request")).toMatch(/TCP check ends/);
  });

  it("says what went wrong at the failed step of the user's own round, and only there", () => {
    const note = (s: Subject, step: "tcp" | "tls") => noteOf(s, step, lanesOf(s), city);
    const expired = own({ ok: false, errorClass: "TLS_EXPIRED", ttfbMs: null, tlsMs: null });
    expect(note(expired, "tls")).toBe("Frankfurt: expired. The TLS certificate has expired, so browsers refuse the site.");
    expect(note(expired, "tcp")).not.toMatch(/expired/);
    expect(note(simulate(SAMPLE, { id: "expired-cert", where: CODES, earlier: 0 }), "tls")).toBe("");
  });

  it("uses one speed for every bar, and plays the longest in at most 15 s", () => {
    for (const ms of [3, 90, 740, 10_200, 42_000]) expect(ms * paceOf(ms)).toBeLessThanOrEqual(15_000);
    expect(paceOf(740)).toBe(20);
  });

  it("stands still in a step that took no time", () => {
    const l = laneOf(own({ dnsMs: 4, tlsMs: null, connectMs: 10, ttfbMs: 20, totalMs: 40 }, { target: "http://shop.example.com/" }), "fra");
    expect(spanOf("tcp", l, 500)).toEqual([4, 14]);
    expect(spanOf("tls", l, 500)).toEqual([14, 14]);
    expect(spanOf("vote", l, 500)).toEqual([500, 500]);
  });
});

describe("the recorded round", () => {
  it("is up, and stops before the last two steps", () => {
    expect(SAMPLE.round.verdict).toBe("UP");
    expect(STEPS.filter((x) => state(SAMPLE, x).is === "skipped")).toEqual(["streak", "alert"]);
  });

  it("holds nothing the page doesn't use", () => {
    expect(JSON.stringify(SAMPLE)).not.toMatch(/probe_?version|user_?id|monitor_?id/i);
  });

  it("has one sentence for each step, and states one certificate once", () => {
    const lanes = lanesOf(SAMPLE);
    const all = sentences(SAMPLE, lanes, city);
    expect(all.map((x) => x.step)).toEqual([...STEPS]);
    for (const x of all) expect(x.text.length).toBeGreaterThan(10);
    expect(factsOf(SAMPLE, "tls", lanes, city)).toEqual([{ label: "Certificate", value: "valid until 16 March 2027" }]);
  });
});

// The same file is run against the probe's own check in pkg/checks/breaks_test.go.
describe("break it", () => {
  it("offers only failures the probe was tested with", () => {
    for (const b of BREAKS) expect(cases).toContainEqual(expect.objectContaining({ id: b.id, step: b.step, errorClass: b.errorClass, statusCode: b.statusCode }));
  });

  it.each(BREAKS.map((b) => b.id))("%s: records what the probe records, and fails at its step", (id) => {
    const want = cases.find((c) => c.id === id)!;
    const s = simulate(SAMPLE, { id, where: CODES, earlier: 0 });
    for (const r of s.round.results) {
      const got = Object.entries({ dns: r.dnsMs, tcp: r.connectMs, tls: r.tlsMs, request: r.ttfbMs }).flatMap(([k, v]) => (v === null ? [] : [k]));
      expect(got).toEqual(want.recorded);
      expect([r.ok, r.errorClass, r.statusCode]).toEqual([false, want.errorClass, want.statusCode]);
      expect(laneOf(s, r.region).failedAt).toBe(want.step);
      expect(r.totalMs).toBeLessThanOrEqual(SAMPLE.monitor.timeoutMs);
    }
  });

  it("opens an incident on the second Down round, and none for one city", () => {
    const run = (where: string[], earlier: number) => simulate(SAMPLE, { id: "closed-port", where, earlier });
    const first = run(CODES, 0);
    expect([first.round.verdict, first.round.incident, first.round.alerts]).toEqual(["DOWN", null, []]);
    expect(state(first, "alert").is).toBe("skipped");
    const second = run(CODES, 1);
    expect(second.round.incident?.openedHere).toBe(true);
    expect(second.round.alerts).toHaveLength(1);
    expect(state(second, "alert").is).toBe("done");
    for (const earlier of [0, 1]) {
      const one = run(["sin"], earlier);
      expect([one.round.verdict, one.round.incident, one.round.alerts]).toEqual(["DEGRADED", null, []]);
      expect(one.round.before.map((x) => x.verdict)).toEqual(earlier ? ["DEGRADED"] : []);
    }
  });

  it("leaves the recorded round as it was", () => {
    const before = JSON.stringify(SAMPLE);
    simulate(SAMPLE, { id: "cut-body", where: CODES, earlier: 1 });
    expect(JSON.stringify(SAMPLE)).toBe(before);
  });
});
