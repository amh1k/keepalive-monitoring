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
import { detail, isoAt, latest, liveJson, MID, MID2, summary, T } from "../fixtures";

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
