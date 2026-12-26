// Load test: how many monitors one 2 GB server carries, and what gets slow first.
//   node tests/load/run.ts check | up [--hosts 4000] | seed [--history-monitors 300] [--days 2]
//   node tests/load/run.ts run --cpu burst|floor|both [--steps 100,300,600,1000,2000,4000] [--intervals mixed|60]
//                          [--visitors 20] [--warmup 120] [--measure 360] [--stop-on pipeline|any|never]
//   node tests/load/run.ts redis-full | compression | summary | stop | down      (all with [--results dir])
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Mix, pipelineBroken, type StepFile } from "./analyze.ts";
import { compression } from "./compression.ts";
import { redisFull } from "./redisfull.ts";
import { history, seedHistory } from "./seed.ts";
import { assertAlone, check, close, CPU_MODES, type CpuMode, down, healthy, hostCount, setLimits, stop, up } from "./stack.ts";
import { runStep, stamp, STEP_DEFAULTS } from "./step.ts";
import { type AnyFile, summarize, toMarkdown } from "./summary.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    hosts: { type: "string", default: "4000" },
    "history-monitors": { type: "string", default: "300" },
    days: { type: "string", default: "2" },
    cpu: { type: "string", default: "burst" },
    steps: { type: "string", default: "100,300,600,1000,2000,4000" },
    intervals: { type: "string", default: "mixed" },
    visitors: { type: "string", default: String(STEP_DEFAULTS.visitors) },
    warmup: { type: "string", default: String(STEP_DEFAULTS.warmupS) },
    measure: { type: "string", default: String(STEP_DEFAULTS.measureS) },
    "stop-on": { type: "string", default: "pipeline" },
    results: { type: "string", default: join(import.meta.dirname, "results") },
  },
});
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const results = resolve(values.results);

function whole(name: string, text: string, min: number, max: number): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name}: ${text} is not a whole number from ${min} to ${max}`);
  return n;
}
function oneOf<T extends string>(name: string, text: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(text)) throw new Error(`${name}: ${text} is not one of ${allowed.join(", ")}`);
  return text as T;
}
const mix = (): Mix => oneOf("--intervals", values.intervals, ["mixed", "60"]);

const ctl = new AbortController();
function onSignals(): void {
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      if (!ctl.signal.aborted) log(`${sig}: saving what was recorded and putting everything back, please wait`);
      ctl.abort(`stopped by ${sig}`);
    });
  }
}
async function ready(monitors: number): Promise<void> {
  await assertAlone();
  await check();
  if (hostCount() < monitors) throw new Error(`the stack has ${hostCount()} hosts, ${monitors} are needed: run up with --hosts ${monitors}`);
  await healthy();
  if (!(await history())) throw new Error('no history yet: run "npm run load:seed" first');
}
/** After the last run the services get their CPU back, the memory limit stays. */
const release = () => setLimits(null).catch((e) => log(`the CPU limit is still set: ${e instanceof Error ? e.message : e}`));

async function run(): Promise<void> {
  const steps = [...new Set(values.steps.split(",").map((s) => whole("--steps", s, 20, 9_999)))].sort((a, b) => a - b);
  const cpus = values.cpu === "both" ? (Object.keys(CPU_MODES) as CpuMode[]) : [oneOf("--cpu", values.cpu, Object.keys(CPU_MODES) as CpuMode[])];
  const stopOn = oneOf("--stop-on", values["stop-on"], ["pipeline", "any", "never"]);
  const opts = {
    mix: mix(), visitors: whole("--visitors", values.visitors, 0, 100), warmupS: whole("--warmup", values.warmup, 0, 3_600),
    measureS: whole("--measure", values.measure, 30, 7_200), results, signal: ctl.signal, log,
  };
  await ready(steps.at(-1)!);
  onSignals();
  const series = stamp();
  const done: StepFile[] = [];
  try {
    for (const cpu of cpus) {
      for (const monitors of steps) {
        if (ctl.signal.aborted) break;
        log(`--- ${cpu}: ${CPU_MODES[cpu]} CPU, ${monitors} monitors`);
        const s = await runStep({ ...opts, series, cpu, monitors });
        done.push(s);
        if (s.status !== "complete") break;
        const broken = stopOn === "any" ? Object.values(s.judged).flat().some((j) => j.ok === false) : stopOn === "pipeline" && pipelineBroken(s);
        if (broken) {
          log(`  a limit is broken at ${monitors} monitors: not going higher with ${cpu}`);
          break;
        }
      }
    }
  } finally {
    await release();
  }
  summary();
  if (done.some((s) => s.status !== "complete")) process.exitCode = 1;
}

function summary(): void {
  const files = readdirSync(results).filter((f) => f.endsWith(".json") && !f.endsWith(".raw.json") && f !== "summary.json").sort()
    .map((f) => JSON.parse(readFileSync(join(results, f), "utf8")) as AnyFile);
  const s = summarize(files);
  const md = toMarkdown(s);
  writeFileSync(join(results, "summary.json"), JSON.stringify(s, null, 1));
  writeFileSync(join(results, "summary.md"), md);
  console.log(md);
}

const commands: Record<string, () => Promise<void> | void> = {
  check: async () => log(`the compose files are valid and stay inside the project: ${Object.keys((await check()).services).join(", ")}`),
  up: () => up(whole("--hosts", values.hosts, 1, 9_999), log),
  seed: async () => {
    await assertAlone();
    await check();
    await healthy();
    const h = await seedHistory(whole("--history-monitors", values["history-monitors"], 20, 2_000), whole("--days", values.days, 1, 14), log);
    log(`synthetic history: ${h.results} results and ${h.rounds} rounds, ${h.from} to ${h.to}, ${h.seconds} s`);
  },
  run,
  "redis-full": async () => {
    await ready(1000);
    onSignals();
    const r = await redisFull({ monitors: [300, 1000], mix: mix(), fillS: 240, fullS: 400, results, signal: ctl.signal, log }).finally(release);
    if (r.status !== "complete") process.exitCode = 1;
  },
  compression: async () => {
    await ready(1);
    const r = await compression({ results, log }).finally(release);
    if (r.status !== "complete") process.exitCode = 1;
  },
  summary, stop, down: () => down(log),
};
try {
  const command = commands[positionals[0] ?? ""];
  if (!command) throw new Error(`usage: node tests/load/run.ts ${Object.keys(commands).join(" | ")}`);
  await command();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await close();
}
