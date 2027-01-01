import { describe, expect, it } from "vitest";
import { type RawUptime, share, toUptime } from "../../../src/monitors/uptime.js";

const H = 3_600_000;
const NOW = Date.parse("2027-01-15T12:30:00Z");
const HOUR = Math.floor(NOW / H);
/** The newest `n` hours with 60 rounds each, this one with 30. */
const hours = (n: number, failed: Record<number, number> = {}): RawUptime["hours"] =>
  Array.from({ length: n }, (_, i) => [HOUR - i, (i === 0 ? 30 : 60) - (failed[i] ?? 0), failed[i] ?? 0, 0]);
const raw = (over: Partial<RawUptime> = {}): RawUptime => ({
  now: NOW, cron: false, created: NOW - 400 * 24 * H, paused: null, hours: hours(24 * 92),
  day: { passed: 1440, failed: 0, unknown: 0, hours: 24, first: NOW - 24 * H }, incidents: [], ...over,
});
const pick = <K extends string>(r: RawUptime, ...keys: K[]) =>
  toUptime(r).map((p) => [p.period, ...keys.map((k) => (p as unknown as Record<string, unknown>)[k])]);

describe("share", () => {
  it("rounds down, so 100 means that nothing failed", () => {
    expect([share(99_996, 4), share(9_999_999, 1), share(5, 0), share(0, 5), share(2, 1)]).toEqual([99.99, 99.99, 100, 0, 66.66]);
  });
  it("is null without rounds, never 0 or 100", () => expect(share(0, 0)).toBeNull());
});

describe("toUptime", () => {
  it("counts whole UTC days with today, as the status page, and exactly 24 hours", () => {
    const day = 12 + 1; // hours of today so far
    const edge = (days: number) => day + 24 * (days - 1); // the first hour before the period
    const r = raw({ hours: hours(24 * 92, { [edge(7) - 1]: 1, [edge(7)]: 10, [edge(90)]: 50 }) });
    expect(pick(r, "failed", "passed")).toEqual([
      ["24h", 0, 1440], ["7d", 1, edge(7) * 60 - 30 - 1], ["30d", 11, edge(30) * 60 - 30 - 11], ["90d", 11, edge(90) * 60 - 30 - 11],
    ]);
    expect(pick(r, "availability", "covers")).toEqual([["24h", 100, null], ["7d", 99.98, null], ["30d", 99.97, null], ["90d", 99.99, null]]);
  });

  it("leaves out rounds without an answer, and counts them", () => {
    const r = raw({ hours: [[HOUR, 10, 0, 5], [HOUR - 1, 0, 0, 60]], created: NOW - 2 * H, day: { passed: 10, failed: 0, unknown: 65, hours: 1, first: NOW - H / 2 } });
    expect(pick(r, "availability", "unknown", "covers")).toEqual(["24h", "7d", "30d", "90d"].map((p) => [p, 100, 65, "1 hour"]));
  });

  it("no data is null, also when no round had an answer", () => {
    for (const unknown of [0, 7]) {
      const r = raw({ hours: [[HOUR, 0, 0, unknown]], day: { passed: 0, failed: 0, unknown, hours: 0, first: null } });
      expect(pick(r, "availability", "covers", "incidentMs")).toEqual(["24h", "7d", "30d", "90d"].map((p) => [p, null, null, 0]));
    }
  });

  it("says what a new monitor's data covers", () => {
    const young = (h: number) => raw({
      created: NOW - h * H, hours: hours(h + 1), day: { passed: 1, failed: 0, unknown: 0, hours: Math.min(h, 24), first: NOW - h * H },
    });
    expect(pick(young(0), "covers").map((x) => x[1])).toEqual(Array(4).fill("less than an hour"));
    expect(pick(young(5), "covers").map((x) => x[1])).toEqual(Array(4).fill("5 hours"));
    // 60 hours back from 12:30 is the 13th at 00:30: three dates.
    expect(pick(young(60), "covers").map((x) => x[1])).toEqual([null, "3 days", "3 days", "3 days"]);
    expect(pick(young(24 * 10), "covers").map((x) => x[1])).toEqual([null, null, "11 days", "11 days"]);
  });

  it("an older monitor that was paused for most of the period says so too", () => {
    const r = raw({ hours: hours(24 * 92).filter(([h]) => h < HOUR - 24 * 25) , day: { passed: 0, failed: 0, unknown: 0, hours: 0, first: null } });
    expect(pick(r, "availability", "covers")).toEqual([["24h", null, null], ["7d", null, null], ["30d", 100, "5 days"], ["90d", 100, "65 days"]]);
  });

  it("incident time: only inside the period, until now while it is open", () => {
    const at = (h: number) => NOW - h * H;
    const r = raw({ incidents: [[at(24 * 20), at(24 * 20 - 2)], [at(25), at(23)], [at(0.5), null]] });
    expect(pick(r, "incidents", "incidentMs")).toEqual([["24h", 2, 1.5 * H], ["7d", 2, 2.5 * H], ["30d", 3, 4.5 * H], ["90d", 3, 4.5 * H]]);
  });

  it("a pause inside an incident is not incident time", () => {
    // Paused now: the time of the pause is known.
    expect(pick(raw({ incidents: [[NOW - 10 * H, null]], paused: NOW - 9.5 * H }), "incidentMs").map((x) => x[1])).toEqual(Array(4).fill(0.5 * H));
    // Resumed since: the hours without a round are left out.
    const gap = raw({ hours: hours(24 * 92).filter(([h]) => h < HOUR - 30 || h > HOUR - 3), incidents: [[(HOUR - 31) * H, (HOUR - 1) * H]] });
    expect(pick(gap, "incidentMs").slice(1).map((x) => x[1])).toEqual(Array(3).fill(2 * H));
  });

  it("an incident that ended exactly when the period began is not in it", () => {
    expect(pick(raw({ incidents: [[NOW - 30 * H, NOW - 24 * H]] }), "incidents")[0]).toEqual(["24h", 0]);
  });

  it("a cron job has no incident time, and days without a run are not missing data", () => {
    const weekly: RawUptime["hours"] = Array.from({ length: 13 }, (_, i) => [HOUR - 24 * 7 * i - 24, i === 1 ? 0 : 1, i === 1 ? 1 : 0, 0]);
    const day = { passed: 0, failed: 0, unknown: 0, hours: 0, first: null };
    const old = raw({ cron: true, hours: weekly, day, incidents: [[NOW - 24 * 8 * H, NOW - 24 * H]] });
    expect(pick(old, "availability", "covers", "incidents", "incidentMs")).toEqual([
      ["24h", null, null, 0, null], ["7d", 100, null, 1, null], ["30d", 80, null, 1, null], ["90d", 92.3, null, 1, null],
    ]);
    const young = raw({ cron: true, created: NOW - 24 * 9 * H, hours: weekly.slice(0, 2), day });
    expect(pick(young, "covers").map((x) => x[1])).toEqual([null, null, "7 days", "7 days"]);
  });
});
