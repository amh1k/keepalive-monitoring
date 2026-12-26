// What happens when the evaluators are gone for long: how fast Redis fills, and what a full Redis breaks.
//
// Expected from reading the code: the scheduler stops at 800,000 entries (publisher.go), sized for 768 MB, so with 128 MB
// Redis refuses writes first. The scheduler then keeps 10,000 results and drops the oldest. The API's rate limits
// and the login limit let everything through (their stores can't count), reads and live streams go on, and alerts
// still leave because the notifier also polls. Recovery is in doubt when an evaluator starts while Redis is full:
// XGROUP CREATE is refused with OOM, not BUSYGROUP, and consumer.go tries it again for ever without reading.
import { sleepMs } from "../chaos/stack.ts";
import { checksPerMinute, redisForecast, roundStats, type Mix, type StreamSample } from "./analyze.ts";
import { emailOf, setMonitors } from "./seed.ts";
import {
  assertMemory, buildInfo, container, CPU_MODES, fleet, problemLogs, query, readStream, redis, redisMemory, resetRateLimits, setLimits, sink,
} from "./stack.ts";
import { every, hold, message, readRounds, save, stamp, Stopped } from "./step.ts";
import { Browser } from "./visitors.ts";

const EVALUATORS = ["evaluator-a", "evaluator-b"] as const;
const PROD_MAX = 128 * 1024 * 1024;
const ROOM = 4 * 1024 * 1024; // what is left when the evaluators stop in the second part

export type RedisFullOptions = { monitors: number[]; mix: Mix; fillS: number; fullS: number; results: string; signal: AbortSignal; log: (s: string) => void };
const setMax = (bytes: number) => redis().call("CONFIG", "SET", "maxmemory", bytes);
const xlen = async () => Number(await redis().call("XLEN", "ka:results"));
const caughtUp = (s: StreamSample) => s.lagS !== null && s.lagS < 2;

/** Waits until the evaluators have caught up; false when they don't in time. */
async function drained(limitMs: number, signal: AbortSignal): Promise<number | null> {
  const from = Date.now();
  while (Date.now() - from < limitMs) {
    const s = [await readStream()];
    await hold(5_000, signal);
    s.push(await readStream());
    if (s.every(caughtUp)) return Math.round((Date.now() - from) / 1000);
  }
  return null;
}
/** Whether Redis takes a write now: what it says when it doesn't. */
async function writeProblem(): Promise<string | null> {
  try {
    await redis().call("SET", "ka:load:probe", "1", "EX", 5);
    return null;
  } catch (e) {
    return message(e);
  }
}

/** What a user and an alert meet right now. */
async function behaviour(account: number, address: string) {
  const web = new Browser(address);
  const part = (r: { status: number; error?: string }, ms = web.calls.at(-1)!.ms) => ({ status: r.status, ms: Math.round(ms), ...(r.error && { error: r.error }) });
  const login = part(await web.login(account));
  const list = await web.request<{ monitors: { id: string }[] }>("/monitors", "/monitors");
  const monitors = part(list);
  const ctl = new AbortController();
  const stream = web.live((list.body?.monitors ?? []).slice(0, 20).map((m) => m.id), ctl.signal, () => ctl.abort(), () => {});
  await Promise.race([stream, sleepMs(16_000)]);
  ctl.abort();
  const live = web.calls.find((c) => c.route.startsWith("GET /live"));
  // A test alert goes through the outbox and the notifier like a real one.
  const sentAt = Date.now();
  const channel = (await web.request<{ channels: { id: string }[] }>("/channels", "/channels")).body?.channels?.[0]?.id;
  const test = channel ? await web.request("/channels/:id/test", `/channels/${channel}/test`, "POST") : { status: 0, error: "no channel" };
  let arrivedMs: number | null = null;
  for (let i = 0; i < 30 && test.status > 0 && test.status < 300 && arrivedMs === null; i++) {
    const [r] = await query("SELECT extract(epoch FROM o.delivered_at) * 1000 AS at FROM outbox o WHERE o.channel_id = $1 AND o.created_at >= $2 AND o.status = 'DELIVERED' ORDER BY o.created_at DESC LIMIT 1", [channel, new Date(sentAt - 1_000)]);
    if (r) arrivedMs = Math.round(Number(r.at) - sentAt);
    else await sleepMs(1_000);
  }
  return { at: Date.now(), account, login, monitors, liveReady: live ? { status: live.status, ms: Math.round(live.ms) } : null, testAlert: { ...part(test), arrivedMs } };
}
/** Wrong passwords from one address for one account: after how many the API says 429, or null when it never does. */
async function guesses(address: string, n = 25): Promise<{ firstRefused: number | null; statuses: Record<string, number> }> {
  const web = new Browser(address);
  const statuses: Record<string, number> = {};
  let firstRefused: number | null = null;
  for (let i = 1; i <= n; i++) {
    const { status } = await web.request("/auth/login", "/auth/login", "POST", { email: emailOf(1).replace("@", `-${address}@`), password: "wrong-password-1" });
    statuses[status] = (statuses[status] ?? 0) + 1;
    if (status === 429) firstRefused ??= i;
  }
  return { firstRefused, statuses };
}

export async function redisFull(o: RedisFullOptions): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const id = `${stamp()}-redis-full`;
  const samples: (StreamSample & { writeProblem: string | null })[] = [];
  const out: Record<string, unknown> = { schema: 1, kind: "redis-full", id, status: "error", error: null, startedAt, mix: o.mix, samples };
  let loop: ReturnType<typeof every> | null = null;
  let stopped = false; // the evaluators
  try {
    assertMemory();
    await setLimits(CPU_MODES.burst);
    await setMax(PROD_MAX);
    out.build = await buildInfo();
    await sink.clear();
    await fleet.mode("*", "up");

    // 1. How many bytes an entry takes, with production's maxmemory.
    const sizes: Record<string, unknown>[] = [];
    out.sizes = sizes;
    for (const n of o.monitors) {
      o.log(`  ${n} monitors: filling the stream for ${o.fillS} s with the evaluators stopped`);
      await setMonitors(n, o.mix);
      await hold(90_000, o.signal);
      if ((await drained(120_000, o.signal)) === null) throw new Error("the evaluators don't keep up before the test");
      await container("stop", ...EVALUATORS);
      stopped = true;
      const a = { at: Date.now(), entries: await xlen(), ...(await redisMemory()) };
      await hold(o.fillS * 1000, o.signal);
      const b = { at: Date.now(), entries: await xlen(), ...(await redisMemory()) };
      const streamBytes = Number(await redis().call("MEMORY", "USAGE", "ka:results", "SAMPLES", 0));
      const added = b.entries - a.entries;
      if (added <= 0) throw new Error("no entries were added");
      const perEntry = (b.used - a.used) / added;
      const entriesPerMinute = checksPerMinute(n, o.mix);
      await container("start", ...EVALUATORS);
      stopped = false;
      sizes.push({
        monitors: n, before: a, after: b, added, entriesPerMinute, measuredPerMinute: Math.round(added / ((b.at - a.at) / 60_000)),
        bytesPerEntry: { usedMemory: Math.round(perEntry), memoryUsage: Math.round(streamBytes / b.entries) },
        until128Mb: redisForecast({ maxBytes: PROD_MAX, baseBytes: a.used, bytesPerMinute: entriesPerMinute * perEntry, entriesPerMinute }),
        drainedAfterS: await drained(300_000, o.signal),
      });
    }

    // 2. A full Redis, within minutes: only this part gets a smaller maxmemory.
    const n = Math.max(...o.monitors);
    const monitors = await setMonitors(n, o.mix);
    if ((await drained(300_000, o.signal)) === null) throw new Error("the evaluators don't keep up before the test");
    await resetRateLimits();
    const probes: Record<string, unknown>[] = [];
    out.behaviour = probes;
    let turn = 0;
    // Another account and address each time, so that no limit for one person is met.
    const look = async (when: string) => probes.push({ when, ...(await behaviour((turn % 15) + 2, `198.51.100.${++turn}`)) });
    const wrong: Record<string, unknown> = {};
    out.wrongPasswords = wrong;
    await look("before");
    wrong.before = await guesses("198.51.100.201");
    loop = every(5_000, async () => samples.push({ ...(await readStream()), writeProblem: await writeProblem() }));
    const phase: Record<string, number | null> = { evaluatorsStopped: Date.now(), full: null, evaluatorsStarted: null, recovered: null, maxRestored: null };
    out.times = phase;
    await container("stop", ...EVALUATORS);
    stopped = true;
    const max = (await redisMemory()).used + ROOM;
    out.maxmemory = max;
    await setMax(max);
    o.log(`  maxmemory ${Math.round(max / 1024 / 1024)} MB: waiting until Redis is full`);
    const fullBy = Date.now() + 20 * 60_000;
    while (!samples.at(-1)?.writeProblem?.startsWith("OOM")) {
      if (Date.now() > fullBy) throw new Error("Redis did not fill within 20 minutes");
      await hold(2_000, o.signal);
    }
    phase.full = samples.at(-1)!.at;
    o.log(`  full: keeping it so for ${o.fullS} s`);
    wrong.full = await guesses("198.51.100.202");
    while (Date.now() < phase.full + o.fullS * 1000) {
      await look("full");
      await hold(30_000, o.signal);
    }
    o.log("  starting the evaluators: does it recover by itself?");
    await container("start", ...EVALUATORS);
    stopped = false;
    phase.evaluatorsStarted = Date.now();
    const recovers = async (limitMs: number) => {
      const by = Date.now() + limitMs;
      while (Date.now() < by) {
        await hold(5_000, o.signal);
        const last = samples.slice(-2);
        if (last.length === 2 && last.every((s) => caughtUp(s) && s.writeProblem === null)) return Date.now();
      }
      return null;
    };
    phase.recovered = await recovers(10 * 60_000);
    out.recoveredByItself = phase.recovered !== null;
    await look(phase.recovered ? "recovered" : "not recovered after 10 minutes");
    await setMax(PROD_MAX);
    phase.maxRestored = Date.now();
    if (!phase.recovered) out.recoveredWithMoreMemory = (await recovers(5 * 60_000)) !== null;
    await hold(90_000, o.signal); // some normal rounds, and all of them closed
    await look("after");
    const [from, to] = [phase.evaluatorsStopped!, Date.now() - 60_000];
    out.rounds = roundStats(monitors, await readRounds(monitors, from, to), from, to);
    out.status = "complete";
  } catch (e) {
    out.status = e instanceof Stopped ? "aborted" : "error";
    out.error = message(e);
  } finally {
    await loop?.stop();
    // Put back what this scenario changed, whatever happened.
    const undo: string[] = [];
    await setMax(PROD_MAX).catch((e) => undo.push(message(e)));
    if (stopped) await container("start", ...EVALUATORS).catch((e) => undo.push(message(e)));
    out.undoErrors = undo;
    out.logs = await problemLogs(startedAt, Date.now()).catch((e) => ({ unreadable: message(e) }));
    out.finishedAt = Date.now();
    save(o.results, `${id}.json`, out);
  }
  o.log(`  ${id}: ${out.status}${out.error ? ` (${out.error})` : ""}`);
  return out;
}
