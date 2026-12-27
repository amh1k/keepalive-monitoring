// One step: a number of monitors, a warm-up, a measured phase without visitors and one with them.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { lockHolders, sleepMs } from "../chaos/stack.ts";
import {
  alertStats, type ApiCall, apiStats, checksPerMinute, growthPerDay, judge, limitProblem, type LoadMonitor, type Mix, MONITORS_PER_ACCOUNT,
  type PhaseMetrics, type PhaseName, pickDown, prng, resourceStats, type ResultCount, roundStats, type RoundRow, statementDelta,
  type Statement, type StepFile, streamStats, type StreamSample, unavailable,
} from "./analyze.ts";
import { history, setMonitors } from "./seed.ts";
import {
  assertLimits, assertMemory, buildInfo, cgroupSamples, CPU_MODES, type CpuMode, fleet, MEMORY_BYTES, pool, problemLogs, query,
  readStream, resetRateLimits, restarts, setLimits, shortIds, sink,
} from "./stack.ts";
import { type Crowd, enter } from "./visitors.ts";

export const STEP_DEFAULTS = { warmupS: 120, measureS: 360, visitors: 20 };
const RAMP_S = 45;
const SETTLE_S = 75; // a round is sent up to 20 s after its slot and closed at most 40 s after that
const OUTAGE_EVERY_S = 180;

export class Stopped extends Error {}
/** Waits, but gives up on Ctrl-C and when the machine runs out of memory. */
export async function hold(ms: number, signal: AbortSignal): Promise<void> {
  const end = Date.now() + ms;
  do {
    if (signal.aborted) throw new Stopped(String(signal.reason));
    assertMemory();
    await sleepMs(Math.max(0, Math.min(1_000, end - Date.now())));
  } while (Date.now() < end);
}
export function save(dir: string, name: string, data: unknown): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(`${file}.tmp`, JSON.stringify(data, null, name.endsWith(".raw.json") ? undefined : 1));
  renameSync(`${file}.tmp`, file);
}
export const stamp = () => new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Runs `tick` every few seconds until stop(). Errors end up in `errors`, not in the log. */
export function every(ms: number, tick: () => Promise<unknown>) {
  let on = true;
  const errors: string[] = [];
  const loop = (async () => {
    while (on) {
      const next = Date.now() + ms;
      await tick().catch((e) => errors.push(message(e)));
      while (on && Date.now() < next) await sleepMs(Math.min(500, Math.max(0, next - Date.now())));
    }
  })();
  return { errors, stop: async () => { on = false; await loop; } };
}

// ---- Readings ----

/** Ticks of all cores since boot: Docker Desktop's containers run on this kernel too. */
function machineTicks(): { all: number; idle: number } {
  const t = readFileSync("/proc/stat", "utf8").split("\n")[0]!.trim().split(/\s+/).slice(1, 9).map(Number);
  return { all: t.reduce((a, b) => a + b, 0), idle: t[3]! + t[4]! };
}

export const readStatements = async (): Promise<Statement[]> => (await query(`
  SELECT s.queryid::text AS id, s.userid::regrole::text AS role, s.query, s.calls, s.total_exec_time AS ms, s.blk_read_time AS read_ms, s.rows
  FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid WHERE d.datname = 'keepalive'`))
  .map((r) => ({ id: r.id, role: r.role, query: r.query, calls: Number(r.calls), ms: r.ms, readMs: r.read_ms, rows: Number(r.rows) }));

const readCounters = async () => (await query(`
  SELECT pg_current_wal_lsn()::text AS lsn, extract(epoch FROM clock_timestamp()) * 1000 AS at,
         b.buffers_checkpoint + b.buffers_clean + b.buffers_backend AS buffers_written, b.checkpoints_timed, b.checkpoints_req,
         d.blks_read, d.blks_hit, d.xact_commit, d.temp_bytes, d.deadlocks, d.conflicts
  FROM pg_stat_bgwriter b, pg_stat_database d WHERE d.datname = 'keepalive'`))[0]!;

export async function readSizes() {
  const out: Record<string, { totalBytes: number; tableBytes: number; indexBytes: number; rows: number; bytesPerRow: number | null }> = {};
  for (const table of ["check_results", "rounds"]) {
    const [r] = await query(`SELECT sum(table_bytes) AS t, sum(index_bytes) AS i, sum(total_bytes) AS total, approximate_row_count($1::regclass) AS n
      FROM hypertable_detailed_size($1::regclass)`, [table]);
    const rows = Number(r.n);
    out[table] = { totalBytes: Number(r.total), tableBytes: Number(r.t), indexBytes: Number(r.i), rows, bytesPerRow: rows ? Math.round(Number(r.total) / rows) : null };
  }
  const [db] = await query("SELECT pg_database_size('keepalive') AS n");
  return { ...out, databaseBytes: Number(db.n) } as { check_results: (typeof out)[string]; rounds: (typeof out)[string]; databaseBytes: number };
}

const readJobs = () => query(`
  SELECT j.proc_name, j.hypertable_name, s.last_run_status, s.total_failures::int AS failures, extract(epoch FROM s.last_run_duration)::float AS last_s
  FROM timescaledb_information.jobs j JOIN timescaledb_information.job_stats s USING (job_id) ORDER BY last_s DESC NULLS LAST`);

export const readSettings = () => query(`SELECT name, setting, unit, source FROM pg_settings WHERE name IN (
  'shared_buffers','effective_cache_size','maintenance_work_mem','work_mem','max_connections','max_worker_processes','max_parallel_workers',
  'max_parallel_workers_per_gather','timescaledb.max_background_workers','max_wal_size','min_wal_size','wal_buffers','checkpoint_timeout',
  'checkpoint_completion_target','random_page_cost','effective_io_concurrency','synchronous_commit','shared_preload_libraries','track_io_timing','jit')`);

export async function readRounds(monitors: LoadMonitor[], from: number, to: number): Promise<RoundRow[]> {
  const ms = (c: string) => `extract(epoch FROM ${c}) * 1000`;
  const rows = await query(`
    SELECT r.monitor_id, ${ms("r.scheduled_at")} AS slot, ${ms("r.dispatched_at")} AS dispatched, ${ms("r.closed_at")} AS closed,
           r.close_reason, r.verdict, ${ms("c.received")} AS received, ${ms("c.started")} AS started
    FROM rounds r LEFT JOIN (
      SELECT monitor_id, scheduled_at, max(received_at) AS received, max(started_at) FILTER (WHERE source = 'PROBE') AS started
      FROM check_results WHERE scheduled_at >= $1 AND scheduled_at < $2 GROUP BY 1, 2) c USING (monitor_id, scheduled_at)
    WHERE r.scheduled_at >= $1 AND r.scheduled_at < $2 AND r.monitor_id = ANY($3::uuid[])`, [new Date(from), new Date(to), monitors.map((m) => m.id)]);
  const n = (x: unknown) => (x === null ? null : Math.round(Number(x)));
  return rows.map((r) => ({
    id: r.monitor_id, slot: n(r.slot)!, dispatchedAt: n(r.dispatched), closedAt: n(r.closed), reason: r.close_reason, verdict: r.verdict,
    receivedAt: n(r.received), startedAt: n(r.started),
  }));
}
const readUnavailable = (from: number, to: number) => query<ResultCount>(`
  SELECT source::text, CASE WHEN source = 'PROBE_UNAVAILABLE' THEN left(error_detail, 80) END AS detail, count(*)::int AS n
  FROM check_results WHERE scheduled_at >= $1 AND scheduled_at < $2 GROUP BY 1, 2`, [new Date(from), new Date(to)]);

// ---- The step ----

export type StepOptions = {
  series: string; cpu: CpuMode; mix: Mix; monitors: number; warmupS: number; measureS: number; visitors: number;
  results: string; signal: AbortSignal; log: (s: string) => void;
};
type Mark = { at: number; ticks: ReturnType<typeof machineTicks>; counters: Awaited<ReturnType<typeof readCounters>>; statements: Statement[]; restarts: number };

export async function runStep(o: StepOptions): Promise<StepFile> {
  const startedAt = Date.now();
  const id = `${stamp()}-${o.cpu}-${o.mix}-${o.monitors}`;
  const out: StepFile = {
    schema: 1, kind: "step", id, series: o.series, status: "error", error: null, cpu: o.cpu, mix: o.mix, monitors: o.monitors,
    checksPerMinute: checksPerMinute(o.monitors, o.mix), startedAt, finishedAt: 0, phases: [], judged: {},
    options: { warmupS: o.warmupS, measureS: o.measureS, visitors: o.visitors }, machine: "laptop: one of its cores is not a Lightsail vCPU",
  };
  const stream: StreamSample[] = [];
  const outages: { at: number; hosts: string[] }[] = [];
  const raw: Record<string, unknown> = { schema: 1, kind: "raw", id, stream, outages };
  const loops: { errors: string[]; stop(): Promise<void> }[] = [];
  let crowd: Crowd | null = null;
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();

  const mark = async (): Promise<Mark> => ({ at: Date.now(), ticks: machineTicks(), counters: await readCounters(), statements: await readStatements(), restarts: await restarts() });
  const measured: { name: PhaseName; a: Mark; b: Mark; delayMs: number }[] = [];
  const measure = async (name: PhaseName) => {
    o.log(`  ${name}: measuring for ${o.measureS} s`);
    const a = await mark();
    delay.reset();
    await hold(o.measureS * 1000, o.signal);
    const delayMs = Math.round(delay.percentile(99) / 1e4) / 100;
    measured.push({ name, a, b: await mark(), delayMs });
  };

  try {
    assertMemory();
    await setLimits(CPU_MODES[o.cpu]);
    out.build = await buildInfo();
    out.history = await history();
    out.postgres = await readSettings();
    await sink.clear();
    await fleet.forget();
    await fleet.mode("*", "up");
    const monitors = await setMonitors(o.monitors, o.mix);
    out.sizesBefore = await readSizes();
    o.log(`  ${o.monitors} monitors, ${out.checksPerMinute} checks a minute; warming up for ${o.warmupS} s`);

    loops.push(every(5_000, async () => stream.push(await readStream())));
    const random = prng(o.monitors);
    loops.push(every(OUTAGE_EVERY_S * 1000, async () => {
      const hosts = pickDown(monitors, random);
      await fleet.mode("*", "up");
      await fleet.mode(hosts, "down");
      outages.push({ at: Date.now(), hosts });
    }));
    await hold(o.warmupS * 1000, o.signal);
    await measure("quiet");
    if (o.visitors > 0) {
      await resetRateLimits();
      crowd = enter(o.visitors, Math.ceil(o.monitors / MONITORS_PER_ACCOUNT));
      await hold(RAMP_S * 1000, o.signal);
      out.signedIn = crowd.signedIn();
      await measure("visitors");
      await crowd.leave();
    }

    // The last rounds must close and the last alerts arrive before anything is counted.
    await hold(SETTLE_S * 1000, o.signal);
    const drainBy = Date.now() + 120_000;
    while (Date.now() < drainBy && (stream.at(-1)?.lagS ?? 99) > 2) await hold(5_000, o.signal);
    await assertLimits({ memoryBytes: MEMORY_BYTES, cpus: CPU_MODES[o.cpu] });

    const first = measured[0]!.a.at;
    const last = measured.at(-1)!.b.at;
    const cgroup = await cgroupSamples(first - 10_000, last + 10_000);
    raw.cgroup = cgroup;
    raw.names = shortIds();
    const arrivals = await sink.all();
    const calls: ApiCall[] = crowd?.calls ?? [];
    raw.calls = calls;
    raw.rounds = {};
    if (!cgroup.length) throw new Error("no samples of the shared cgroup");
    for (const s of cgroup) {
      const problem = limitProblem(s, { memoryBytes: MEMORY_BYTES, cpus: CPU_MODES[o.cpu] });
      if (problem) throw new Error(`the shared limit was not in force at ${new Date(s.at).toISOString()}: ${problem}`);
    }
    for (const m of measured) {
      const [from, to] = [m.a.at, m.b.at];
      const rounds = await readRounds(monitors, from, to);
      (raw.rounds as Record<string, unknown>)[m.name] = rounds;
      const queued = (await query("SELECT idempotency_key AS key, extract(epoch FROM created_at) * 1000 AS at FROM outbox WHERE created_at >= $1 AND created_at < $2", [new Date(from), new Date(to)]))
        .map((r) => ({ key: r.key as string, createdAt: Number(r.at) }));
      const [wal] = await query("SELECT pg_wal_lsn_diff($1, $2)::float AS n", [m.b.counters.lsn, m.a.counters.lsn]);
      const phase: PhaseMetrics & Record<string, unknown> = {
        phase: m.name, from, to,
        rounds: roundStats(monitors, rounds, from, to), checks: unavailable(await readUnavailable(from, to)), alerts: alertStats(queued, arrivals),
        stream: streamStats(stream, from, to), resources: resourceStats(cgroup, shortIds(), from, to), restarts: m.b.restarts - m.a.restarts,
        api: m.name === "visitors" ? apiStats(calls.filter((c) => c.at >= from && c.at < to)) : null,
        statements: statementDelta(m.a.statements, m.b.statements),
        walMb: Math.round((wal.n / 1024 / 1024) * 10) / 10, generatorDelayP99Ms: m.delayMs,
        // Everything on the laptop, other programs included: near all cores means the step was disturbed.
        machineCpus: Math.round((1 - (m.b.ticks.idle - m.a.ticks.idle) / (m.b.ticks.all - m.a.ticks.all)) * cpus().length * 100) / 100,
        postgres: Object.fromEntries(Object.keys(m.a.counters).filter((k) => k !== "lsn" && k !== "at").map((k) => [k, Number(m.b.counters[k]) - Number(m.a.counters[k])])),
      };
      out.phases.push(phase);
      out.judged[m.name] = judge(phase);
    }
    out.logins = apiStats(calls.filter((c) => c.route === "POST /auth/login"));
    const sizes = await readSizes();
    out.sizesAfter = sizes;
    out.growthPerDay = growthPerDay({
      checksPerMinute: out.checksPerMinute, bytesPerResult: sizes.check_results.bytesPerRow ?? 0, bytesPerRound: sizes.rounds.bytesPerRow ?? 0,
    });
    out.jobs = await readJobs();
    out.locks = await lockHolders(pool);
    out.status = "complete";
  } catch (e) {
    out.status = e instanceof Stopped ? "aborted" : "error";
    out.error = message(e);
  } finally {
    delay.disable();
    await crowd?.leave().catch(() => {});
    for (const l of loops) await l.stop();
    out.loopErrors = loops.flatMap((l) => l.errors).slice(0, 20);
    await fleet.mode("*", "up").catch(() => {});
    out.logs = await problemLogs(startedAt, Date.now()).catch((e) => ({ unreadable: message(e) }));
    out.finishedAt = Date.now();
    save(o.results, `${id}.raw.json`, raw);
    save(o.results, `${id}.json`, out);
  }
  o.log(`  ${id}: ${out.status}${out.error ? ` (${out.error})` : ""}`);
  for (const [phase, list] of Object.entries(out.judged)) {
    const broken = list.filter((j) => j.ok === false);
    o.log(`  ${phase}: ${broken.length ? broken.map((j) => `${j.label} = ${j.value} (limit ${j.limit})`).join("; ") : "every limit holds"}`);
  }
  return out;
}
