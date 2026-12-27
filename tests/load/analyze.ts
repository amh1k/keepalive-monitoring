// Turns what a load step recorded into numbers and judges them. Pure: no clock, no Docker, no database.
import { median, percentile, slotsBetween } from "../chaos/analyze.ts";

export const REGIONS = ["fra", "iad", "sin"] as const;
/** The production services: they share one memory and CPU limit. */
export const LIMITED = ["db", "redis", "api", "scheduler-a", "scheduler-b", "evaluator-a", "evaluator-b", "notifier"] as const;

// ---- The monitors ----

export type Mix = "mixed" | "60";
export const MONITORS_PER_ACCOUNT = 20;

/** Monitor number n (from 1): mixed is 10% 30 s, 70% 60 s and 20% 300 s, evenly spread over the accounts. */
export function intervalOf(n: number, mix: Mix): number {
  if (mix === "60") return 60;
  const i = n % 10;
  return i === 0 ? 30 : i <= 7 ? 60 : 300;
}
/** Checks (results) per minute of the first n monitors in all regions. */
export function checksPerMinute(n: number, mix: Mix): number {
  let perMinute = 0;
  for (let i = 1; i <= n; i++) perMinute += 60 / intervalOf(i, mix);
  return Math.round(perMinute * REGIONS.length * 10) / 10;
}

export type LoadMonitor = { id: string; host: string; userId: string; intervalS: number; jitterMs: number };

/** Repeatable random numbers from 0 to 1 (mulberry32). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Hosts to take down together: 1%, at least 3. Only monitors that can fail twice before the next change. */
export function pickDown(monitors: LoadMonitor[], random: () => number): string[] {
  const pool = monitors.filter((m) => m.intervalS <= 60).map((m) => m.host);
  const n = Math.min(pool.length, Math.max(3, Math.round(monitors.length / 100)));
  const out: string[] = [];
  while (out.length < n) out.push(...pool.splice(Math.floor(random() * pool.length), 1));
  return out;
}

// ---- Rounds ----

export type RoundRow = {
  id: string; slot: number; dispatchedAt: number | null; closedAt: number | null; reason: string | null; verdict: string | null;
  /** Of its results: the newest arrival, and the latest start of a check at a probe. */
  receivedAt: number | null; startedAt: number | null;
};
const seconds = (ms: number | null) => (ms === null ? null : Math.round(ms) / 1000);
const maxOf = (xs: number[]) => (xs.length ? xs.reduce((a, b) => Math.max(a, b)) : null);
export type Spread = { n: number; p50: number | null; p95: number | null; p99: number | null; max: number | null };
/** Milliseconds in, seconds out. */
export function spread(ms: number[]): Spread {
  return { n: ms.length, p50: seconds(median(ms)), p95: seconds(percentile(ms, 95)), p99: seconds(percentile(ms, 99)), max: seconds(maxOf(ms)) };
}

export function roundStats(monitors: LoadMonitor[], rounds: RoundRow[], from: number, to: number) {
  const seen = new Set(rounds.map((r) => `${r.id}|${r.slot}`));
  let expected = 0;
  let missed = 0;
  for (const m of monitors) {
    for (const s of slotsBetween(m, from, to)) {
      if (s >= to) continue; // the end belongs to the next phase, as in the queries
      expected++;
      if (!seen.has(`${m.id}|${s}`)) missed++;
    }
  }
  const diffs = (a: (r: RoundRow) => number | null, b: (r: RoundRow) => number | null) =>
    rounds.flatMap((r) => { const [x, y] = [a(r), b(r)]; return x === null || y === null ? [] : [x - y]; });
  const judged = rounds.filter((r) => r.reason === "ALL_REPORTED");
  return {
    expected, missed,
    notClosed: rounds.filter((r) => r.closedAt === null).length,
    unknown: rounds.filter((r) => r.verdict === "UNKNOWN").length,
    byDeadline: rounds.filter((r) => r.reason === "DEADLINE").length,
    /** Slot to dispatch (the tick), as schedule_drift_ms means it. */
    delay: spread(diffs((r) => r.dispatchedAt, (r) => r.slot)),
    /** Slot to the start of the round's last check: also holds the wait for a free probe call. */
    start: spread(diffs((r) => r.startedAt, (r) => r.slot)),
    /** Last result received to round closed, for rounds in which every region reported. */
    verdict: spread(judged.flatMap((r) => (r.closedAt === null || r.receivedAt === null ? [] : [r.closedAt - r.receivedAt]))),
  };
}

export type ResultCount = { source: string; detail: string | null; n: number };
/** Checks that got no answer from a probe, by reason. The texts are dispatch.go's. */
export function unavailable(counts: ResultCount[]) {
  const out = { results: 0, concurrencyCap: 0, hostCap: 0, other: 0 };
  for (const c of counts) {
    out.results += c.n;
    if (c.source !== "PROBE_UNAVAILABLE") continue;
    if (c.detail === "skipped: probe concurrency limit") out.concurrencyCap += c.n;
    else if (c.detail === "skipped: per-host rate limit") out.hostCap += c.n;
    else out.other += c.n;
  }
  return out;
}

// ---- Alerts ----

/** Rows queued in the phase, and when the receiver first accepted each key. */
export function alertStats(queued: { key: string; createdAt: number }[], arrivals: { key: string; at: number; status: number }[]) {
  const first = new Map<string, number>();
  for (const a of arrivals) if (a.status === 200) first.set(a.key, Math.min(a.at, first.get(a.key) ?? Infinity));
  const waits = queued.flatMap((q) => (first.has(q.key) ? [first.get(q.key)! - q.createdAt] : []));
  return { queued: queued.length, notReceived: queued.length - waits.length, wait: spread(waits) };
}

// ---- Requests of the visitors ----

/** Status 0: no answer (refused, cut or timed out); ms is then the time waited. */
export type ApiCall = { at: number; route: string; status: number; ms: number };
const failed = (c: ApiCall) => c.status === 0 || c.status >= 500;
export const SLOW_MS = 1_000;
const MIN_CALLS = 20;

export function apiStats(calls: ApiCall[]) {
  const group = (cs: ApiCall[]) => ({
    ...spread(cs.map((c) => c.ms)), errors: cs.filter(failed).length,
    rateLimited: cs.filter((c) => c.status === 429).length,
    refused: cs.filter((c) => c.status >= 400 && c.status < 500 && c.status !== 429).length,
  });
  const names = [...new Set(calls.map((c) => c.route))].sort();
  const routes = Object.fromEntries(names.map((r) => [r, group(calls.filter((c) => c.route === r))]));
  return {
    all: group(calls), routes,
    slow: names.filter((r) => routes[r]!.n >= MIN_CALLS && routes[r]!.p95! * 1000 > SLOW_MS),
  };
}

// ---- The shared limit ----

/** One line of cgstat.sh: container id (first 12 characters, or "." for all together) to its counters. */
export type CgSample = { at: number; groups: Record<string, Record<string, string>> };

export function parseSample(line: string): CgSample | null {
  const space = line.indexOf(" ");
  const at = Date.parse(line.slice(0, space));
  if (space < 0 || Number.isNaN(at)) return null;
  const groups: CgSample["groups"] = {};
  for (const item of line.slice(space + 1).split(" ")) {
    const m = /^([0-9a-f]{12}|\.):([\w.]+)=(\S+)$/.exec(item);
    if (m) (groups[m[1]!] ??= {})[m[2]!] = m[3]!;
  }
  return groups["."] ? { at, groups } : null;
}

export type Limits = { memoryBytes: number; cpus: number | null };
export const cpuMax = (cpus: number | null) => (cpus === null ? "max 100000" : `${Math.round(cpus * 100_000)} 100000`);
/** What is wrong with the limits in force, or null. */
export function limitProblem(s: CgSample, want: Limits): string | null {
  const g = s.groups["."]!;
  const wrong = [["memory.max", String(want.memoryBytes)], ["memory.swap.max", "0"], ["cpu.max", cpuMax(want.cpus).replace(" ", ",")]]
    .filter(([k, v]) => g[k!] !== v).map(([k, v]) => `${k} is ${g[k!] ?? "missing"}, not ${v}`);
  return wrong.length ? wrong.join("; ") : null;
}

const MB = 1024 * 1024;
const mb = (bytes: number) => Math.round((bytes / MB) * 10) / 10;

/** Use between two moments, for each container and for all together ("shared"). */
export function resourceStats(samples: CgSample[], names: Record<string, string>, from: number, to: number) {
  const inside = samples.filter((s) => s.at >= from && s.at <= to);
  const ids = [...new Set(inside.flatMap((s) => Object.keys(s.groups)))];
  const one = (id: string) => {
    const rows = inside.flatMap((s) => (s.groups[id] ? [{ at: s.at, g: s.groups[id]! }] : []));
    const num = (g: Record<string, string>, k: string) => Number(g[k] ?? 0);
    // Counters start again when a container restarts.
    const steps = rows.slice(1).map((r, i) => ({ ms: r.at - rows[i]!.at, from: rows[i]!.g, to: r.g }));
    const grown = (k: string) => steps.reduce((sum, s) => sum + Math.max(0, num(s.to, k) - num(s.from, k)), 0);
    const ms = steps.reduce((sum, s) => sum + s.ms, 0);
    const cpu = (usec: number, over: number) => (over > 0 ? Math.round((usec / 1000 / over) * 1000) / 1000 : null);
    /** Memory that can't be dropped under pressure: the page cache is left out, shared memory is not. */
    const needed = rows.map((r) => num(r.g, "anon") + num(r.g, "shmem") + num(r.g, "kernel"));
    return {
      samples: rows.length,
      cpuMean: cpu(grown("usage_usec"), ms),
      cpuMax: maxOf(steps.flatMap((s) => cpu(Math.max(0, num(s.to, "usage_usec") - num(s.from, "usage_usec")), s.ms) ?? [])),
      /** Share of the time in which threads were held back by cpu.max, summed over CPUs. */
      throttled: cpu(grown("throttled_usec"), ms),
      neededMeanMb: needed.length ? mb(needed.reduce((a, b) => a + b) / needed.length) : null,
      neededMaxMb: needed.length ? mb(maxOf(needed)!) : null,
      /** With the page cache: near the limit this is normal. */
      totalMaxMb: rows.length ? mb(maxOf(rows.map((r) => num(r.g, "memory.current")))!) : null,
      peakEverMb: rows.length ? mb(maxOf(rows.map((r) => num(r.g, "memory.peak")))!) : null,
      memoryStallS: Math.round(grown("memory_stall_usec") / 1e4) / 100,
      limitHits: grown("events_max"), oomKills: grown("events_oom_kill"),
      readMb: mb(grown("rbytes")), writtenMb: mb(grown("wbytes")),
    };
  };
  return Object.fromEntries(ids.map((id) => [id === "." ? "shared" : (names[id] ?? id), one(id)])) as Record<string, ReturnType<typeof one>>;
}

// ---- The results stream and the disk ----

export type StreamSample = { at: number; lagS: number | null; pending: number | null; entries: number | null; usedBytes: number | null };
export function streamStats(samples: StreamSample[], from: number, to: number) {
  const inside = samples.filter((s) => s.at >= from && s.at <= to);
  const pick = (k: "lagS" | "pending" | "entries" | "usedBytes") => inside.flatMap((s) => (s[k] === null ? [] : [s[k]!]));
  const used = maxOf(pick("usedBytes"));
  return {
    samples: inside.length, noAnswer: inside.filter((s) => s.lagS === null).length,
    lagP99S: percentile(pick("lagS"), 99), lagMaxS: maxOf(pick("lagS")), pendingMax: maxOf(pick("pending")),
    entriesMax: maxOf(pick("entries")), redisUsedMaxMb: used === null ? null : mb(used),
  };
}

/** Megabytes a day before compression. */
export function growthPerDay(o: { checksPerMinute: number; bytesPerResult: number; bytesPerRound: number }) {
  const results = o.checksPerMinute * 1440;
  const rounds = results / REGIONS.length;
  return { results, resultsMb: mb(results * o.bytesPerResult), roundsMb: mb(rounds * o.bytesPerRound) };
}

export const STREAM_MAX_ENTRIES = 800_000; // publisher.go MaxEntries
export const STREAM_MAX_AGE_H = 12; // publisher.go MaxAge
/** With the evaluators stopped: hours until Redis is full, and which stop comes first. */
export function redisForecast(o: { maxBytes: number; baseBytes: number; bytesPerMinute: number; entriesPerMinute: number }) {
  const round = (x: number) => Math.round(x * 10) / 10;
  const hours = { memory: round((o.maxBytes - o.baseBytes) / o.bytesPerMinute / 60), entries: round(STREAM_MAX_ENTRIES / o.entriesPerMinute / 60), age: STREAM_MAX_AGE_H };
  const first = (Object.keys(hours) as (keyof typeof hours)[]).reduce((a, b) => (hours[b] < hours[a] ? b : a));
  return { hours, first };
}

// ---- Statements ----

export type Statement = { id: string; role: string; query: string; calls: number; ms: number; readMs: number; rows: number };
/** What was added between two readings of pg_stat_statements, the longest total first. */
export function statementDelta(before: Statement[], after: Statement[], top = 15) {
  const old = new Map(before.map((s) => [`${s.role}|${s.id}`, s]));
  const r = (x: number) => Math.round(x * 100) / 100;
  const all = after.map((s) => {
    const b = old.get(`${s.role}|${s.id}`);
    const calls = s.calls - (b?.calls ?? 0);
    const ms = s.ms - (b?.ms ?? 0);
    return { role: s.role, query: s.query.replace(/\s+/g, " ").trim().slice(0, 200), calls, ms: r(ms), meanMs: calls ? r(ms / calls) : 0, readMs: r(s.readMs - (b?.readMs ?? 0)), rows: s.rows - (b?.rows ?? 0) };
  }).filter((s) => s.calls > 0);
  return { totalMs: r(all.reduce((sum, s) => sum + s.ms, 0)), top: all.sort((a, b) => b.ms - a.ms).slice(0, top) };
}

// ---- The verdict ----

export type PhaseName = "quiet" | "visitors";
export type PhaseMetrics = {
  phase: PhaseName; from: number; to: number;
  rounds: ReturnType<typeof roundStats>;
  checks: ReturnType<typeof unavailable>;
  alerts: ReturnType<typeof alertStats>;
  stream: ReturnType<typeof streamStats>;
  resources: ReturnType<typeof resourceStats>;
  restarts: number;
  api: ReturnType<typeof apiStats> | null;
  statements: ReturnType<typeof statementDelta> | null;
  walMb: number | null;
  /** The generator's own event loop: when this is long, the API numbers are too. */
  generatorDelayP99Ms: number | null;
};
export type Judged = { key: string; label: string; limit: number; value: number | null; ok: boolean | null };

/** Every limit, and whether it holds: null when there was nothing to measure. */
export function judge(p: PhaseMetrics): Judged[] {
  const under = (key: string, label: string, limit: number, value: number | null): Judged => ({ key, label, limit, value, ok: value === null ? null : value < limit });
  const none = (key: string, label: string, value: number): Judged => ({ key, label, limit: 0, value, ok: value === 0 });
  return [
    under("delay", "Schedule delay p99, s (10.3)", 21, p.rounds.delay.p99),
    none("missed", "Rounds missed", p.rounds.missed),
    under("verdict", "Result received to round closed p99, s (10.3)", 5, p.rounds.verdict.p99),
    under("alert", "Alert queued to received p95, s (10.3)", 30, p.alerts.wait.p95),
    none("concurrency", "Checks skipped by the probe concurrency cap", p.checks.concurrencyCap),
    under("lag", "Results stream lag, longest, s (alert ResultsStreamLag)", 60, p.stream.lagMaxS),
    none("oom", "Out-of-memory kills and restarts", (p.resources.shared?.oomKills ?? 0) + p.restarts),
    ...(p.api
      ? [under("api", "API p95 over all routes, s", SLOW_MS / 1000, p.api.all.p95), none("apiErrors", "API requests without an answer or with a 5xx", p.api.all.errors)]
      : []),
  ];
}
const isApi = (key: string) => key.startsWith("api");

export type StepStatus = "complete" | "aborted" | "error";
export type StepFile = {
  schema: 1; kind: "step"; id: string; series: string; status: StepStatus; error: string | null;
  cpu: string; mix: Mix; monitors: number; checksPerMinute: number; startedAt: number; finishedAt: number;
  phases: PhaseMetrics[]; judged: Record<string, Judged[]>;
  [more: string]: unknown;
};

/** Whether to go to a larger size: a slow API alone doesn't stop, checks and alerts out of their limits do. */
export const pipelineBroken = (s: Pick<StepFile, "judged">) => Object.values(s.judged).flat().some((j) => j.ok === false && !isApi(j.key));

/** The first size and phase at which something broke, for one series; pipeline and API apart. */
export function firstBroken(steps: StepFile[], which: "api" | "pipeline") {
  for (const s of [...steps].sort((a, b) => a.monitors - b.monitors)) {
    for (const phase of ["quiet", "visitors"] as const) {
      const broken = (s.judged[phase] ?? []).filter((j) => j.ok === false && isApi(j.key) === (which === "api"));
      if (broken.length) return { monitors: s.monitors, phase, broken };
    }
  }
  return null;
}
