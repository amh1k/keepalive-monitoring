import { create, fromJsonString } from "@bufbuild/protobuf";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { CheckPoint } from "../../src/api/types";
import { LiveResultSchema, LiveUpdateSchema, Verdict, type LiveUpdate } from "../../src/gen/keepalive/v1/events_pb";
import {
  applyLive,
  applyLiveToList,
  checkFromLive,
  latestFromLive,
  mergeChecks,
  mergeSnapshot,
  verdictName,
  withAsOf,
} from "../../src/live/merge";
import { cronDetail, detail, isoAt, latest, liveJson, MID, MID2, summary, T } from "../fixtures";

const live = (j: object): LiveUpdate => fromJsonString(LiveUpdateSchema, JSON.stringify(j), { ignoreUnknownFields: true });
const point = (region: string, at: number, totalMs = 100): CheckPoint => ({
  scheduledAt: isoAt(at), region, ok: true, errorClass: null, dnsMs: 1, connectMs: 2, tlsMs: 3, ttfbMs: 4, totalMs, isAnomaly: false, isColdStart: false,
});

describe("merge", () => {
  it("withAsOf takes the newest latest scheduledAt", () => {
    const d = withAsOf(detail({ latest: [latest("fra", T), latest("iad", T + 5000)] }));
    expect(d.asOf).toBe(T + 5000);
    expect(withAsOf(detail({ latest: [] })).asOf).toBe(0);
  });

  describe("a cron job", () => {
    const DAY = 86_400_000;
    const hb = (at: number, verdict: string, result: object) =>
      live({
        monitorId: MID, verdict, verdictSinceMs: String(at), regions: {},
        results: [{ result: { monitorId: MID, region: "hb", scheduledAtMs: String(at), startedAtMs: String(at), ...result }, late: false }],
      });

    it("an hb result updates the page live", () => {
      const m = applyLive(withAsOf(cronDetail()), hb(T + DAY, "VERDICT_UP", { ok: true, timings: { totalMs: 9000 } }));
      expect(m.heartbeat).toMatchObject({ lastPingAt: isoAt(T + DAY), lastPingOk: true, lastRunMs: 9000, nextDueAt: isoAt(T + 2 * DAY) });
      expect(m.latest).toHaveLength(1);
      expect(m.latest[0]).toMatchObject({ region: "hb", scheduledAt: isoAt(T + DAY), totalMs: 9000 });
      // Not a city, so never among the cities' answers, even if a message names it.
      const named = applyLive(m, live({ monitorId: MID, verdict: "VERDICT_UP", verdictSinceMs: String(T), regions: { hb: { ok: true } }, results: [] }));
      expect(named.state).toEqual({ verdict: "UP", verdictSince: isoAt(T), regionStatus: {} });
      expect(applyLiveToList([summary(MID, "Job")], live({ monitorId: MID, verdict: "VERDICT_UP", regions: { hb: { ok: true } } }))[0]?.state?.regionStatus).toEqual({});
    });

    it("a failed run is a ping; a missed or unjudged one is not", () => {
      const m = withAsOf(cronDetail());
      const failed = applyLive(m, hb(T + DAY, "VERDICT_DOWN", { ok: false, errorClass: "HEARTBEAT_FAILED" }));
      expect(failed.heartbeat).toMatchObject({ lastPingAt: isoAt(T + DAY), lastPingOk: false, lastRunMs: null });
      const missed = applyLive(m, hb(T + DAY, "VERDICT_DOWN", { ok: false, errorClass: "HEARTBEAT_MISSED" }));
      expect(missed.heartbeat).toEqual(m.heartbeat);
      expect(missed.state?.verdict).toBe("DOWN");
      const gap = applyLive(m, hb(T + DAY, "VERDICT_UP", { ok: false, errorClass: "PROBE_UNAVAILABLE", errorDetail: "INGEST_GAP" }));
      expect(gap.heartbeat).toEqual(m.heartbeat);
    });

    it("an older snapshot keeps the newer ping but brings the new settings", () => {
      const m = applyLive(withAsOf(cronDetail()), hb(T + DAY, "VERDICT_UP", { ok: true }));
      const merged = mergeSnapshot(m, withAsOf(cronDetail({ tokenPrefix: "Zz9999", graceS: 60 })));
      expect(merged.heartbeat).toMatchObject({ lastPingAt: isoAt(T + DAY), nextDueAt: isoAt(T + 2 * DAY), tokenPrefix: "Zz9999", graceS: 60 });
    });
  });

  it("a stale snapshot never overwrites a newer live update", () => {
    const data = withAsOf(detail());
    expect(data.asOf).toBe(T);
    const afterLive = applyLive(data, live(liveJson(MID, "iad", T + 30_000, "VERDICT_DOWN", 0, false)));
    expect(afterLive.state?.verdict).toBe("DOWN");

    const stale = withAsOf(detail({ name: "Shop (renamed)" }));
    const merged = mergeSnapshot(afterLive, stale);
    expect(merged.state?.verdict).toBe("DOWN");
    expect(merged.latest.find((l) => l.region === "iad")?.scheduledAt).toBe(isoAt(T + 30_000));
    expect(merged.name).toBe("Shop (renamed)");
    expect(merged.asOf).toBe(T + 30_000);
  });

  it("a newer snapshot replaces live data", () => {
    const afterLive = applyLive(withAsOf(detail()), live(liveJson(MID, "iad", T + 30_000, "VERDICT_DOWN", 0, false)));
    const newer = withAsOf(
      detail({
        state: { verdict: "UP", verdictSince: isoAt(T + 60_000), regionStatus: { iad: { ok: true, ms: 70 } } },
        latest: [latest("fra", T + 60_000), latest("iad", T + 60_000, { totalMs: 70 }), latest("sin", T + 60_000)],
      }),
    );
    const merged = mergeSnapshot(afterLive, newer);
    expect(merged.state?.verdict).toBe("UP");
    expect(merged.latest.map((l) => l.scheduledAt)).toEqual([isoAt(T + 60_000), isoAt(T + 60_000), isoAt(T + 60_000)]);
    expect(merged.asOf).toBe(T + 60_000);
  });

  it("an older live update keeps the state but no older latest", () => {
    const data = withAsOf(detail());
    const after = applyLive(data, live(liveJson(MID, "fra", T - 60_000, "VERDICT_DOWN", 0, false)));
    expect(after.state?.verdict).toBe("UP");
    expect(after.latest.find((l) => l.region === "fra")?.scheduledAt).toBe(isoAt(T));
  });

  it("mergeChecks dedupes and trims", () => {
    const now = T + 10 * 60_000;
    const old = [point("fra", T - 70 * 60_000), point("iad", T), point("fra", T)];
    const add = [point("fra", T, 150), point("fra", T + 60_000)];
    const out = mergeChecks(old, add, 60 * 60_000, now);
    expect(out.map((c) => `${c.region}@${c.scheduledAt}`)).toEqual([
      `fra@${isoAt(T)}`,
      `iad@${isoAt(T)}`,
      `fra@${isoAt(T + 60_000)}`,
    ]);
    expect(out[0]!.totalMs).toBe(150);
  });

  it("a live result keeps the cold start that a read found", () => {
    const read = { ...point("fra", T), isColdStart: true };
    expect(mergeChecks([read], [{ ...point("fra", T), isAnomaly: true }], 60 * 60_000, T + 1000)).toEqual([read]);
  });

  it("verdictName and checkFromLive", () => {
    expect(verdictName(Verdict.DEGRADED)).toBe("DEGRADED");
    expect(verdictName(Verdict.UNSPECIFIED)).toBe("UNKNOWN");
    expect(verdictName(Verdict.UP)).toBe("UP");
    expect(verdictName(Verdict.DOWN)).toBe("DOWN");

    const fixture = readFileSync(resolve(__dirname, "../../../../proto/testdata/live_update.json"), "utf8");
    const u = fromJsonString(LiveUpdateSchema, fixture, { ignoreUnknownFields: true });
    const c = checkFromLive(u.results[0]!);
    expect(c.scheduledAt).toBe(new Date(1765454400000).toISOString());
    expect(c.region).toBe("sin");
    expect(c.ok).toBe(false);
    expect(c.dnsMs).toBe(0);
    expect(c.totalMs).toBeNull();

    const l = latestFromLive(u.results[0]!);
    expect(l.errorClass).toBe("TCP_TIMEOUT");
    expect(l.statusCode).toBeNull();
    expect(l.late).toBe(true);
    expect(latestFromLive(create(LiveResultSchema)).startedAt).toBeNull();
  });

  it("applyLiveToList changes only the matching monitor", () => {
    const list = [summary(MID, "Shop"), summary(MID2, "Blog")];
    const out = applyLiveToList(list, live(liveJson(MID2, "iad", T, "VERDICT_DEGRADED", 300)));
    expect(out[0]).toBe(list[0]);
    expect(out[1]!.state?.verdict).toBe("DEGRADED");
    expect(out[1]!.state?.regionStatus.iad).toEqual({ ok: true, ms: 300 });
    expect(applyLiveToList(list, live(liveJson("other", "iad", T, "VERDICT_DOWN", 1)))).toBe(list);
  });
});
