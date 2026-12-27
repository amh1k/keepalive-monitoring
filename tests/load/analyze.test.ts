import { describe, expect, it } from "vitest";
import {
  alertStats, apiStats, type CgSample, checksPerMinute, cpuMax, firstBroken, growthPerDay, intervalOf, judge, limitProblem, type LoadMonitor,
  parseSample, type PhaseMetrics, pickDown, pipelineBroken, prng, redisForecast, resourceStats, type RoundRow, roundStats, statementDelta,
  type StepFile, streamStats, unavailable,
} from "./analyze.ts";
import { summarize, toMarkdown } from "./summary.ts";

const T0 = Date.UTC(2026, 11, 26, 12, 0, 0);
const monitor = (n: number, intervalS = 60, jitterMs = 0): LoadMonitor => ({ id: `m${n}`, host: `h${n}`, userId: "u", intervalS, jitterMs });

describe("the monitors", () => {
  it("mixes 10% 30 s, 70% 60 s and 20% 300 s in every ten", () => {
    const all = Array.from({ length: 1000 }, (_, i) => intervalOf(i + 1, "mixed"));
    expect([30, 60, 300].map((s) => all.filter((x) => x === s).length)).toEqual([100, 700, 200]);
    expect(all.slice(0, 10).sort()).toEqual(all.slice(10, 20).sort());
  });
  it("counts the checks of all three regions", () => {
    expect(checksPerMinute(1000, "60")).toBe(3000);
    expect(checksPerMinute(1000, "mixed")).toBe(2820); // (100 x 2 + 700 x 1 + 200 x 0.2) x 3
  });
  it("takes 1% down, at least 3, never a 300 s monitor, and the same ones for the same seed", () => {
    const ms = Array.from({ length: 1000 }, (_, i) => monitor(i + 1, intervalOf(i + 1, "mixed")));
    const down = pickDown(ms, prng(7));
    expect(new Set(down).size).toBe(10);
    expect(down.every((h) => ms.find((m) => m.host === h)!.intervalS <= 60)).toBe(true);
    expect(pickDown(ms, prng(7))).toEqual(down);
    expect(pickDown(ms, prng(8))).not.toEqual(down);
    expect(pickDown(ms.slice(0, 20), prng(1))).toHaveLength(3);
    expect(pickDown([monitor(1)], prng(1))).toEqual(["h1"]);
  });
});

describe("rounds", () => {
  const row = (o: Partial<RoundRow>): RoundRow => ({
    id: "m1", slot: T0, dispatchedAt: T0 + 5_000, closedAt: T0 + 7_000, reason: "ALL_REPORTED", verdict: "UP", receivedAt: T0 + 6_000, startedAt: T0 + 5_500, ...o,
  });
  it("finds missed slots and measures delay, start and verdict", () => {
    const s = roundStats([monitor(1)], [row({}), row({ slot: T0 + 60_000, dispatchedAt: T0 + 70_000, closedAt: null, reason: null, verdict: null, receivedAt: null, startedAt: null })], T0, T0 + 180_000);
    expect(s).toMatchObject({ expected: 3, missed: 1, notClosed: 1, unknown: 0, byDeadline: 0 });
    expect(s.delay).toMatchObject({ n: 2, max: 10 });
    expect(s.start).toMatchObject({ n: 1, max: 5.5 });
    expect(s.verdict).toMatchObject({ n: 1, p99: 1 });
  });
  it("leaves rounds closed at the deadline out of the verdict time", () => {
    const s = roundStats([monitor(1)], [row({ reason: "DEADLINE", closedAt: T0 + 45_000 })], T0, T0 + 60_000);
    expect(s.byDeadline).toBe(1);
    expect(s.verdict).toMatchObject({ n: 0, p99: null });
  });
  it("sorts skipped checks by reason", () => {
    expect(unavailable([
      { source: "PROBE", detail: null, n: 90 }, { source: "PROBE_UNAVAILABLE", detail: "skipped: probe concurrency limit", n: 5 },
      { source: "PROBE_UNAVAILABLE", detail: "skipped: per-host rate limit", n: 3 }, { source: "PROBE_UNAVAILABLE", detail: "probe answered 502", n: 2 },
    ])).toEqual({ results: 100, concurrencyCap: 5, hostCap: 3, other: 2 });
  });
});

it("times an alert to its first accepted request and counts the missing ones", () => {
  const s = alertStats([{ key: "a", createdAt: T0 }, { key: "b", createdAt: T0 }],
    [{ key: "a", at: T0 + 500, status: 503 }, { key: "a", at: T0 + 2_000, status: 200 }, { key: "a", at: T0 + 9_000, status: 200 }]);
  expect(s).toMatchObject({ queued: 2, notReceived: 1, wait: { n: 1, max: 2 } });
});

it("judges a route slow by its p95, with enough requests, and keeps 429 apart from errors", () => {
  const calls = [
    ...Array.from({ length: 20 }, (_, i) => ({ at: T0, route: "GET /slow", status: 200, ms: i < 10 ? 100 : 1_500 })),
    { at: T0, route: "GET /once", status: 200, ms: 9_000 }, { at: T0, route: "GET /once", status: 0, ms: 15_000 },
    { at: T0, route: "GET /once", status: 500, ms: 10 }, { at: T0, route: "GET /once", status: 429, ms: 5 }, { at: T0, route: "GET /once", status: 404, ms: 5 },
  ];
  const s = apiStats(calls);
  expect(s.slow).toEqual(["GET /slow"]);
  expect(s.routes["GET /once"]).toMatchObject({ n: 5, errors: 2, rateLimited: 1, refused: 1 });
  expect(s.all.n).toBe(25);
});

describe("the shared cgroup", () => {
  const id = "0123456789ab";
  const line = (at: number, o: { usage: number; own: number; anon: number }) =>
    `${new Date(at).toISOString()} .:memory.current=900 .:memory.max=1530920960 .:memory.swap.max=0 .:cpu.max=40000,100000 .:anon=${o.anon} .:shmem=1048576 .:kernel=0 .:file=77 .:usage_usec=${o.usage} .:throttled_usec=0 .:events_max=0 .:events_oom_kill=0 ${id}:usage_usec=${o.own} ${id}:anon=1048576`;
  const samples = [line(T0, { usage: 0, own: 5_000_000, anon: 1048576 }), line(T0 + 10_000, { usage: 4_000_000, own: 8_000_000, anon: 3 * 1048576 }), line(T0 + 20_000, { usage: 6_000_000, own: 1_000_000, anon: 1048576 })]
    .map((l) => parseSample(l) as CgSample);
  it("reads a line, and nothing from an empty one", () => {
    expect(samples[0]!.groups[id]!.usage_usec).toBe("5000000");
    expect(parseSample(new Date(T0).toISOString() + " ")).toBeNull();
    expect(parseSample("sh: error")).toBeNull();
  });
  it("adds up CPU and memory, also when a container started again", () => {
    const r = resourceStats(samples, { [id]: "db" }, T0, T0 + 20_000);
    expect(r.shared).toMatchObject({ samples: 3, cpuMean: 0.3, cpuMax: 0.4, neededMaxMb: 4, oomKills: 0 });
    expect(r.db).toMatchObject({ cpuMean: 0.15 }); // the restart's step counts as nothing, not as less than nothing
  });
  it("says which limit is not in force", () => {
    const want = { memoryBytes: 1530920960, cpus: 0.4 };
    expect(limitProblem(samples[0]!, want)).toBeNull();
    expect(limitProblem(samples[0]!, { ...want, cpus: 2 })).toContain("cpu.max is 40000,100000, not 200000,100000");
    expect(limitProblem({ at: 0, groups: { ".": {} } }, want)).toContain("memory.max is missing");
    expect(cpuMax(null)).toBe("max 100000");
  });
});

it("takes lag, backlog and unanswered reads of the phase only", () => {
  const s = (at: number, lagS: number | null) => ({ at, lagS, pending: lagS === null ? null : 3, entries: 10, usedBytes: 1048576 });
  expect(streamStats([s(0, 500), s(10, 1), s(20, 4), s(30, null)], 5, 40)).toMatchObject({ samples: 3, noAnswer: 1, lagMaxS: 4, pendingMax: 3, redisUsedMaxMb: 1 });
});

it("extrapolates the growth of a day and the life of a full Redis", () => {
  expect(growthPerDay({ checksPerMinute: 3000, bytesPerResult: 300, bytesPerRound: 200 })).toEqual({ results: 4_320_000, resultsMb: 1236, roundsMb: 274.7 });
  const mb = 1024 * 1024;
  const f = redisForecast({ maxBytes: 128 * mb, baseBytes: 8 * mb, bytesPerMinute: mb, entriesPerMinute: 3000 });
  expect(f).toEqual({ hours: { memory: 2, entries: 4.4, age: 12 }, first: "memory" });
  expect(redisForecast({ maxBytes: 768 * mb, baseBytes: 8 * mb, bytesPerMinute: mb, entriesPerMinute: 3000 }).first).toBe("entries");
});

it("subtracts the statements of before and sorts by total time", () => {
  const q = (id: string, calls: number, ms: number) => ({ id, role: "api", query: `select  ${id}`, calls, ms, readMs: 0, rows: 0 });
  const d = statementDelta([q("1", 10, 100), q("2", 5, 50)], [q("1", 20, 150), q("2", 5, 50), q("3", 1, 80)]);
  expect(d.totalMs).toBe(130);
  expect(d.top.map((s) => [s.query, s.calls, s.ms, s.meanMs])).toEqual([["select 3", 1, 80, 80], ["select 1", 10, 50, 5]]);
});

// ---- The verdict ----

function phase(o: { phase?: "quiet" | "visitors"; delay?: number; missed?: number; verdict?: number; alert?: number | null; api?: number; cap?: number; oom?: number } = {}): PhaseMetrics {
  const sp = (p99: number | null) => ({ n: 5, p50: p99, p95: p99, p99, max: p99 });
  return {
    phase: o.phase ?? "quiet", from: 0, to: 1,
    rounds: { expected: 10, missed: o.missed ?? 0, notClosed: 0, unknown: 0, byDeadline: 0, delay: sp(o.delay ?? 20), start: sp(20), verdict: sp(o.verdict ?? 1) },
    checks: { results: 30, concurrencyCap: o.cap ?? 0, hostCap: 0, other: 0 },
    alerts: { queued: 2, notReceived: 0, wait: sp(o.alert === undefined ? 2 : o.alert) },
    stream: { samples: 3, noAnswer: 0, lagP99S: 1, lagMaxS: 1, pendingMax: 1, entriesMax: 1, redisUsedMaxMb: 1 },
    resources: { shared: { cpuMean: 0.3, neededMaxMb: 700, oomKills: o.oom ?? 0 } } as unknown as PhaseMetrics["resources"],
    restarts: 0, statements: null, walMb: 5, generatorDelayP99Ms: 1,
    api: o.api === undefined ? null : { all: { ...sp(o.api), errors: 0, rateLimited: 0, refused: 0 }, routes: {}, slow: [] },
  };
}
const step = (monitors: number, phases: PhaseMetrics[], more: Partial<StepFile> = {}): StepFile => ({
  schema: 1, kind: "step", id: `s${monitors}`, series: "x", status: "complete", error: null, cpu: "burst", mix: "mixed", monitors, checksPerMinute: monitors * 3,
  startedAt: 0, finishedAt: 1, phases, judged: Object.fromEntries(phases.map((p) => [p.phase, judge(p)])), ...more,
});

describe("the verdict", () => {
  const broken = (p: PhaseMetrics) => judge(p).filter((j) => j.ok === false).map((j) => j.key);
  it("holds the limits of the specification", () => {
    expect(broken(phase())).toEqual([]);
    expect(broken(phase({ delay: 21, verdict: 5, alert: 30, missed: 1, cap: 1, oom: 1 }))).toEqual(["delay", "missed", "verdict", "alert", "concurrency", "oom"]);
    expect(judge(phase({ alert: null })).find((j) => j.key === "alert")!.ok).toBeNull(); // nothing measured is not "holds"
    expect(broken(phase({ api: 1.2 }))).toEqual(["api"]);
  });
  it("goes higher with a slow API, not with late checks", () => {
    expect(pipelineBroken(step(100, [phase({ phase: "visitors", api: 3 })]))).toBe(false);
    expect(pipelineBroken(step(100, [phase({ delay: 40 })]))).toBe(true);
  });
  it("names the first size and phase that broke, API and pipeline apart", () => {
    const steps = [step(600, [phase({ delay: 30 })]), step(300, [phase(), phase({ phase: "visitors", api: 2 })]), step(100, [phase(), phase({ phase: "visitors", api: 0.1 })])];
    expect(firstBroken(steps, "pipeline")).toMatchObject({ monitors: 600, phase: "quiet", broken: [{ key: "delay" }] });
    expect(firstBroken(steps, "api")).toMatchObject({ monitors: 300, phase: "visitors", broken: [{ key: "api" }] });
    expect(firstBroken(steps.slice(2), "api")).toBeNull();
  });
});

it("writes a summary that keeps failed runs and calls the synthetic data synthetic", () => {
  const files = [step(300, [phase({ delay: 30 })]), step(100, [phase()]), step(600, [], { status: "error", error: "no memory" }), { ...compressionFile }];
  const s = summarize(files);
  expect(s.series).toHaveLength(1);
  expect(s.series[0]!.steps.map((x) => x.monitors)).toEqual([100, 300]);
  const md = toMarkdown(s);
  expect(md).toContain("first broken at **300 monitors**, without visitors");
  expect(md).toContain("s600: error (no memory)");
  expect(md).toContain("synthetic data");
  expect(md).toContain("not a Lightsail vCPU");
});
const compressionFile = {
  kind: "compression" as const, id: "c", status: "complete", error: null,
  tables: { check_results: { rows: 10, beforeBytes: 3e6, afterBytes: 3e5, ratio: 10, bytesPerRowBefore: 300, bytesPerRowAfter: 30 } },
};
