// One run: fresh monitors, an outage of half of them, one fault, then everything that was recorded.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { analyze, jitterMs, slotAt, slotsBetween } from "./analyze.ts";
import type { Fault, Scenario } from "./scenarios.ts";
import {
  Account, assertMemory, buildInfo, clockOffsets, container, findContainers, fleet, freeMemoryMb, healContainers, healthy, hostCount,
  hostName, leaderLog, load1, LockPoller, MIN_FREE_MB, pauseMonitors, problemLogs, query, readBacklog, redis, redact, resetRateLimits, type Service,
  sink, sleepMs, states, until, type Holders,
} from "./stack.ts";
import type { BacklogSample, LockChange, LockKind, Monitor, Raw, Result, Round, RunFile, Step, Times } from "./types.ts";

/** KA_TICK of the chaos stack: the scheduler dispatches at every multiple of it. */
const TICK_MS = 20_000;
export const DEFAULTS = {
  monitors: 20, // half at 30 s and half at 60 s; half of each breaks
  faultAfterS: 15,
};
/** The outage starts this long before a dispatch tick, so its first failing checks leave 5 s later. */
const BEFORE_TICK_MS = 5_000;
/** Long enough for three failing rounds of a 60 s monitor (at most 165 s), so a fault may cost one. */
const OUTAGE_S = 180;
const READY_LIMIT_S = 200;
/** How long after the outage incidents and alerts may take to settle, and the least time to wait for late ones. */
const SETTLE_LIMIT_S = 240;
const SETTLE_MIN_S = 45;
/** After the last slot that counts: a tick, a frozen probe's timeout and some room to close its round. */
const CLOSE_LIMIT_S = 60;
const CLOSE_MIN_S = 25;
const LOCK_POLL_MS = 150;
const BACKLOG_POLL_MS = 500;

export class Aborted extends Error {}

export type RunOptions = { results: string; faultAfterS: number; monitors: number; signal: AbortSignal; log: (s: string) => void };

/** Rejects as soon as the signal fires. */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((res, rej) => {
    const stop = () => rej(new Aborted(String(signal.reason)));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    p.then(res, rej).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Polls the locks, the stream and the machine until stopped. */
class Sampler {
  readonly locks: LockChange[] = [];
  readonly backlog: BacklogSample[] = [];
  readonly polls = { lockPolls: 0, longestLockPollGapMs: 0, maxLoad1: 0, minFreeMemoryMb: Infinity };
  holders: Holders = { scheduler: null, evaluator: null };
  private running = true;
  private readonly poller = new LockPoller();
  private readonly loops: Promise<void>[];

  constructor(onLowMemory: (mb: number) => void) {
    const seen: Partial<Record<LockKind, string | null>> = {};
    let last = 0;
    this.loops = [
      this.every(LOCK_POLL_MS, async () => {
        const h = await this.poller.read();
        const at = Date.now();
        if (last) this.polls.longestLockPollGapMs = Math.max(this.polls.longestLockPollGapMs, at - last);
        last = at;
        this.polls.lockPolls++;
        if (h) this.holders = h;
        for (const kind of ["scheduler", "evaluator"] as const) {
          const holder = h ? h[kind] : "?";
          if (seen[kind] !== holder) this.locks.push({ at, kind, holder });
          seen[kind] = holder;
        }
      }),
      this.every(BACKLOG_POLL_MS, async () => {
        const b = await readBacklog().catch(() => ({ lagS: null, pending: null, entries: null }));
        this.backlog.push({ at: Date.now(), ...b });
      }),
      this.every(5_000, async () => {
        const mb = freeMemoryMb();
        this.polls.minFreeMemoryMb = Math.min(this.polls.minFreeMemoryMb, mb);
        this.polls.maxLoad1 = Math.max(this.polls.maxLoad1, load1());
        if (mb < MIN_FREE_MB) onLowMemory(mb);
      }),
    ];
  }

  private async every(ms: number, fn: () => Promise<void>): Promise<void> {
    while (this.running) {
      const from = Date.now();
      await fn();
      await sleepMs(Math.max(10, ms - (Date.now() - from)));
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.all(this.loops);
    await this.poller.close();
  }
}

const ms = (col: string) => `round(extract(epoch FROM ${col}) * 1000, 1)::float8`;

async function rounds(ids: string[]): Promise<Round[]> {
  return query<Round>(
    `SELECT monitor_id AS "monitorId", ${ms("scheduled_at")} AS slot, ${ms("dispatched_at")} AS "dispatchedAt", ${ms("deadline_at")} AS "deadlineAt",
            verdict::text, reporting, failures, ${ms("closed_at")} AS "closedAt", close_reason::text AS reason
     FROM rounds WHERE monitor_id = ANY ($1::uuid[]) ORDER BY scheduled_at`, [ids]);
}

async function database(ids: string[], from: number): Promise<Pick<Raw, "rounds" | "results" | "incidents" | "outbox" | "deliveries" | "systemEvents">> {
  const mine = "SELECT id FROM incidents WHERE monitor_id = ANY ($1::uuid[])";
  return {
    rounds: await rounds(ids),
    results: await query<Result>(
      `SELECT monitor_id AS "monitorId", ${ms("scheduled_at")} AS slot, region, source::text, ${ms("started_at")} AS "startedAt",
              ${ms("received_at")} AS "receivedAt", ok, status_code AS status, error_class AS "errorClass", error_detail AS "errorDetail",
              late, probe_unhealthy AS unhealthy
       FROM check_results WHERE monitor_id = ANY ($1::uuid[]) ORDER BY scheduled_at, region`, [ids]),
    incidents: await query(
      `SELECT id, monitor_id AS "monitorId", ${ms("first_failure_at")} AS "firstFailureAt", ${ms("opened_at")} AS "openedAt",
              ${ms("resolved_at")} AS "resolvedAt", status::text
       FROM incidents WHERE monitor_id = ANY ($1::uuid[]) ORDER BY opened_at`, [ids]),
    outbox: await query(
      `SELECT id, idempotency_key AS key, incident_id AS "incidentId", event_type::text AS event, status::text, attempts,
              ${ms("created_at")} AS "createdAt", ${ms("delivered_at")} AS "deliveredAt", last_error AS "lastError"
       FROM outbox WHERE incident_id IN (${mine}) ORDER BY created_at`, [ids]),
    deliveries: await query(
      `SELECT d.idempotency_key AS key, d.attempt, d.delivered, d.http_status AS "httpStatus", d.error, ${ms("d.at")} AS at
       FROM alert_deliveries d JOIN outbox o USING (idempotency_key) WHERE o.incident_id IN (${mine}) ORDER BY d.at`, [ids]),
    systemEvents: await query(`SELECT ${ms("at")} AS at, kind, region FROM system_events WHERE at >= to_timestamp($1 / 1000.0) ORDER BY at`, [from]),
  };
}

const stamp = (t: number) => new Date(t).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");

export async function runOnce(scenario: Scenario, opts: RunOptions): Promise<{ file: string; run: RunFile }> {
  const startedAt = Date.now();
  const id = `${scenario.name}-${stamp(startedAt)}`;
  const changed = [
    opts.faultAfterS !== DEFAULTS.faultAfterS && `fault+${opts.faultAfterS}s`,
    opts.monitors !== DEFAULTS.monitors && `${opts.monitors} monitors`,
  ].filter(Boolean);
  const times: Times = {
    startedAt, readyAt: null, outageStart: null, faultAt: null, faultRemovedAt: null, outageEnd: null, windowEnd: null, finishedAt: startedAt,
  };
  const run: RunFile = {
    schema: 1, id, scenario: scenario.name, label: [scenario.name, ...changed].join(" "), status: "error", error: null,
    settings: {
      about: scenario.about, tickS: TICK_MS / 1000, monitors: opts.monitors, faultAfterS: opts.faultAfterS, outageS: OUTAGE_S,
      outageBeforeTickS: BEFORE_TICK_MS / 1000, settleLimitS: SETTLE_LIMIT_S, settleMinS: SETTLE_MIN_S, lockPollMs: LOCK_POLL_MS, backlogPollMs: BACKLOG_POLL_MS,
    },
    build: {}, environment: {}, times, raw: null, analysis: null, logs: {},
  };
  const say = (s: string) => opts.log(`${new Date().toISOString().slice(11, 19)} ${id}: ${s}`);

  const stopRun = new AbortController();
  const signal = AbortSignal.any([opts.signal, stopRun.signal]);
  const wait = <T,>(p: Promise<T>) => abortable(p, signal);
  const poll = <T,>(what: string, seconds: number, everyMs: number, fn: () => Promise<T | undefined | false>) =>
    wait(until(what, seconds * 1000, fn, everyMs, signal));
  const waitUntil = async (t: number) => {
    // In short naps: the machine's clock may be corrected meanwhile, and slots follow the clock.
    while (Date.now() < t) await wait(sleepMs(Math.min(1_000, t - Date.now())));
  };
  const steps: Step[] = [];
  const step = (name: string, at = Date.now(), more: Partial<Step> = {}) => {
    steps.push({ at, name, ...more });
    say(name);
  };
  const monitors: Monitor[] = [];
  const active = new Set<string>(); // faults to undo
  let sampler: Sampler | null = null;

  try {
    assertMemory();
    // Leftovers of an interrupted run.
    const healed = await healContainers();
    if (healed.length) step(`started or unpaused ${healed.join(", ")} before the run`);
    await healthy();
    if (await pauseMonitors()) step("paused monitors of an earlier run");
    await fleet.mode("*", "up");
    await fleet.clear();
    await sink.clear();
    await resetRateLimits();
    run.build = await buildInfo();
    run.environment = { node: process.version, clocksAtStart: await clockOffsets(), load1AtStart: load1(), freeMemoryMbAtStart: freeMemoryMb() };
    sampler = new Sampler((mb) => stopRun.abort(`only ${mb} MB of memory available`));

    // Two accounts: one may have at most 20 monitors and 10 channels. Hosts rotate, so that nothing left
    // over from an earlier run can check one of ours.
    const [{ n }] = (await query<{ n: number }>("SELECT count(*)::int AS n FROM monitors WHERE NOT is_demo")) as [{ n: number }];
    const hosts = hostCount();
    if (hosts < opts.monitors) throw new Error(`the stack has only ${hosts} fleet hosts: npm run chaos:up -- --hosts ${opts.monitors}`);
    step("creating monitors");
    let account: Account | null = null;
    for (let i = 0; i < opts.monitors; i++) {
      if (i % 10 === 0) {
        account = await wait(Account.create(`${id}-${i / 10}`));
        await resetRateLimits();
      }
      const host = hostName(((n + i) % hosts) + 1);
      const path = `/webhook/${id}/${host}`;
      const intervalS = i % 2 === 0 ? 30 : 60;
      const monitorId = await wait(account!.monitor(host, intervalS, path));
      monitors.push({ id: monitorId, host, intervalS, broken: i % 4 < 2, path, jitterMs: jitterMs(monitorId, intervalS) });
    }
    const all = monitors.map((x) => x.id);
    const paths = monitors.map((x) => x.path);
    const brokenHosts = monitors.filter((x) => x.broken).map((x) => x.host);

    // Normal rounds first: the fast-lane round and at least one round of the grid.
    await poll("two UP rounds with three regions on every monitor", READY_LIMIT_S, 1_000, async () => {
      const up = (await rounds(all)).filter((r) => r.verdict === "UP" && r.reporting === 3);
      return monitors.every((x) => {
        const own = up.filter((r) => r.monitorId === x.id);
        return own.length >= 2 && own.some((r) => slotAt(x, r.slot) === r.slot);
      });
    });
    times.readyAt = Date.now();
    step("every monitor is UP");

    let tick = Math.ceil(Date.now() / TICK_MS) * TICK_MS;
    while (tick - BEFORE_TICK_MS < Date.now() + 1_000) tick += TICK_MS;
    await waitUntil(tick - BEFORE_TICK_MS);
    times.outageStart = await fleet.mode(brokenHosts, "down");
    active.add("outage");
    step(`outage of ${brokenHosts.length} hosts begins`, times.outageStart);
    await waitUntil(times.outageStart + opts.faultAfterS * 1000);

    const act = async (name: string, detail: string[], fn: () => Promise<Partial<Step> | void>) => {
      const at = Date.now();
      const r = await fn();
      step(`${name} ${detail.join(", ")}`.trim(), r?.at ?? at, { doneAt: r?.doneAt ?? Date.now(), detail: r?.detail });
    };
    const f: Fault = {
      struck: (at = Date.now()) => void (times.faultAt = at),
      removed: (at = Date.now()) => void (times.faultRemovedAt = at),
      sleep: (s) => waitUntil(Date.now() + s * 1000),
      leader(kind) {
        const service = sampler!.holders[kind]?.split("/")[0];
        if (!service) throw new Error(`no ${kind} holds the lock`);
        return service as Service;
      },
      kill: (s) => (active.add("containers"), act("kill", [s], () => container("kill", s))),
      stop: (...s) => (active.add("containers"), act("stop", s, () => container("stop", ...s))),
      start: (...s) => act("start", s, () => container("start", ...s)),
      restart: (s) => (active.add("containers"), act("restart", [s], () => container("restart", s))),
      pause: (...s) => (active.add("containers"), act("pause", s, () => container("pause", ...s))),
      unpause: (...s) => act("unpause", s, () => container("unpause", ...s)),
      answering: (s) => act("answers again:", [s], async () => {
        await poll(`${s} to answer`, 90, 50, () => (s === "db" ? query("SELECT 1") : redis(["PING"])).then((r) => !((r as unknown[])[0] instanceof Error)));
      }),
      receiverFails: (on) => (active.add("receiver"), act(on ? "receiver answers 500" : "receiver healthy", [], async () => void (await sink.fail(paths, on)))),
      receiverDelay: (d) => (active.add("receiver"), act(d ? `receiver answers ${d} ms late` : "receiver on time", [], async () => void (await sink.delay(paths, d)))),
      firstAlert: async () => {
        const h = await poll("the first DOWN alert", OUTAGE_S, 40, async () =>
          (await sink.hooks(`/webhook/${id}/`)).find((x) => x.event === "DOWN" && x.status === 200));
        step("first DOWN arrived", h.at);
        return h;
      },
    };
    await scenario.run(f);

    await waitUntil(times.outageStart + OUTAGE_S * 1000);
    times.outageEnd = await fleet.mode(brokenHosts, "up");
    active.delete("outage");
    step("outage ends", times.outageEnd);

    const settled = async () => {
      const [r] = await query<{ incidents: number; alerts: number }>(
        `SELECT (SELECT count(*) FROM incidents WHERE monitor_id = ANY ($1::uuid[]) AND status <> 'RESOLVED')::int AS incidents,
                (SELECT count(*) FROM outbox o JOIN incidents i ON i.id = o.incident_id
                 WHERE i.monitor_id = ANY ($1::uuid[]) AND o.status IN ('PENDING', 'SENDING'))::int AS alerts`, [all]);
      return r!.incidents === 0 && r!.alerts === 0;
    };
    await waitUntil(times.outageEnd + SETTLE_MIN_S * 1000);
    run.status = "complete";
    while (!(await settled().catch(() => false))) {
      if (Date.now() > times.outageEnd + SETTLE_LIMIT_S * 1000) {
        run.status = "limit";
        break;
      }
      await wait(sleepMs(1_000));
    }
    times.windowEnd = Date.now();
    step(run.status === "complete" ? "incidents and alerts settled" : "the time limit passed with open incidents or alerts");
    // The last slots still need their tick, and a late duplicate alert would show up now.
    await waitUntil(times.windowEnd + CLOSE_MIN_S * 1000);
    await poll("the last rounds to close", CLOSE_LIMIT_S - CLOSE_MIN_S, 1_000, async () => {
      const closed = new Set((await rounds(all)).filter((r) => r.closedAt !== null).map((r) => `${r.monitorId}|${r.slot}`));
      return monitors.every((x) => slotsBetween(x, times.windowEnd! - 40_000, times.windowEnd!).every((s) => closed.has(`${x.id}|${s}`)));
    }).catch((e) => {
      if (e instanceof Aborted) throw e;
      step("some of the last rounds did not close");
    });
  } catch (e) {
    run.status = e instanceof Aborted || signal.aborted ? "aborted" : "error";
    run.error = redact(e instanceof Error ? e.message : String(e));
    say(`${run.status}: ${run.error}`);
  }

  // From here on nothing is abortable: the fault is undone and what was recorded is kept, whatever happened.
  const problems: string[] = [];
  const tryTo = async (what: string, fn: () => Promise<unknown>) => {
    await fn().catch((e) => {
      problems.push(redact(`${what}: ${e instanceof Error ? e.message : e}`));
      say(problems.at(-1)!);
    });
  };
  const ended = await states().catch(() => ({}));
  if (active.has("containers")) {
    await tryTo("start containers", async () => {
      const healed = await healContainers();
      if (healed.length) step(`cleanup started or unpaused ${healed.join(", ")}`);
    });
  }
  if (active.has("outage")) await tryTo("end the outage", async () => void (await fleet.mode("*", "up")));
  if (monitors.length) {
    await tryTo("collect", async () => {
      const ids = monitors.map((x) => x.id);
      const db = await until("Postgres to answer", 60_000, () => database(ids, startedAt));
      run.raw = {
        monitors, ...db, checks: await fleet.log(), hooks: await sink.hooks(`/webhook/${id}/`),
        locks: sampler?.locks ?? [], backlog: sampler?.backlog ?? [], steps, leaderLog: [],
      };
    });
  }
  if (active.has("receiver")) await tryTo("reset the receiver", () => sink.clear());
  // Without our containers, another database could be answering on our port.
  if (Object.keys(ended).length) await tryTo("pause the monitors", () => pauseMonitors());
  else problems.push("monitors not paused: the stack's containers were not found");
  await tryTo("stop sampling", async () => sampler?.stop());
  await tryTo("read the logs", async () => {
    if (!Object.keys(ended).length) await findContainers();
    run.logs = await problemLogs(startedAt, Date.now());
    if (run.raw) run.raw.leaderLog = await leaderLog(startedAt, Date.now());
  });
  await tryTo("read the clocks", async () => void (run.environment.clocksAtEnd = await clockOffsets()));
  times.finishedAt = Date.now();
  Object.assign(run.environment, { ...sampler?.polls, containersAtEnd: ended, cleanupProblems: problems });
  if (run.raw) {
    try {
      run.analysis = analyze(run.raw, times);
    } catch (e) {
      problems.push(`analysis: ${e instanceof Error ? e.stack : e}`);
      say(problems.at(-1)!);
    }
  }
  if (problems.length && (run.status === "complete" || run.status === "limit") && (!run.raw || !run.analysis)) {
    run.status = "error";
    run.error = problems.join("; ");
  }
  mkdirSync(opts.results, { recursive: true });
  const file = join(opts.results, `${id}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify(run));
  renameSync(`${file}.tmp`, file);
  say(`${run.status} after ${Math.round((times.finishedAt - startedAt) / 1000)} s: ${file}`);
  return { file, run };
}
