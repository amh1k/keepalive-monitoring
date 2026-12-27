// Chaos tests: breaks the local stack on purpose and measures what happens.
//   node tests/chaos/run.ts up [--hosts 60] [--no-build]
//   node tests/chaos/run.ts run <scenario|all> [--repeat 1] [--fault-after 15] [--monitors 20] [--results dir]
//   node tests/chaos/run.ts summary [--results dir]
//   node tests/chaos/run.ts stop | down | list
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULTS, runOnce } from "./runner.ts";
import { SCENARIOS } from "./scenarios.ts";
import { down, pool, stop, up } from "./stack.ts";
import { summarize, toMarkdown } from "./summary.ts";
import type { RunFile } from "./types.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  allowNegative: true,
  options: {
    hosts: { type: "string", default: "60" },
    build: { type: "boolean", default: true },
    repeat: { type: "string", default: "1" },
    "fault-after": { type: "string", default: String(DEFAULTS.faultAfterS) },
    monitors: { type: "string", default: String(DEFAULTS.monitors) },
    results: { type: "string", default: join(import.meta.dirname, "results") },
  },
});
const log = (s: string) => console.log(s);

function number(name: "hosts" | "repeat" | "fault-after" | "monitors", min: number, max: number, whole = true): number {
  const n = Number(values[name]);
  if (!Number.isFinite(n) || n < min || n > max || (whole && !Number.isInteger(n))) throw new Error(`--${name} must be a number from ${min} to ${max}`);
  return n;
}

async function run(): Promise<void> {
  const name = positionals[1];
  const chosen = name === "all" ? SCENARIOS : SCENARIOS.filter((s) => s.name === name);
  if (!chosen.length) throw new Error(`run which scenario? all, ${SCENARIOS.map((s) => s.name).join(", ")}`);
  const opts = {
    results: resolve(values.results), faultAfterS: number("fault-after", 0, 60, false), monitors: number("monitors", 4, 100), log,
  };
  const repeat = number("repeat", 1, 100);
  const ctl = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      if (!ctl.signal.aborted) log(`${sig}: undoing the fault and saving what was recorded, please wait`);
      ctl.abort(`stopped by ${sig}`);
    });
  }
  const done: RunFile[] = [];
  // One of each, then again: whatever else the machine is doing is spread over all scenarios.
  for (let i = 0; i < repeat && !ctl.signal.aborted; i++) {
    for (const s of chosen) {
      if (ctl.signal.aborted) break;
      log(`--- ${s.name}, ${i + 1} of ${repeat}`);
      done.push((await runOnce(s, { ...opts, signal: ctl.signal })).run);
    }
  }
  const bad = done.filter((r) => r.status !== "complete");
  log(`${done.length} of ${chosen.length * repeat} runs made, ${done.length - bad.length} complete`);
  for (const r of bad) log(`  ${r.id}: ${r.status}${r.error ? ` (${r.error})` : ""}`);
  if (bad.length || done.length < chosen.length * repeat) process.exitCode = 1;
}

function summary(): void {
  const dir = resolve(values.results);
  const files = readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "summary.json").sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as RunFile);
  const s = summarize(files, SCENARIOS.map((x) => x.name));
  const md = toMarkdown(s);
  writeFileSync(join(dir, "summary.json"), JSON.stringify(s, null, 1));
  writeFileSync(join(dir, "summary.md"), md);
  log(md);
}

const commands: Record<string, () => Promise<void> | void> = {
  up: () => up({ hosts: number("hosts", DEFAULTS.monitors, 5000), build: values.build, log }),
  run, summary, stop, down: () => down(log),
  list: () => SCENARIOS.forEach((s) => log(`${s.name}: ${s.about}`)),
};
try {
  const command = commands[positionals[0] ?? ""];
  if (!command) throw new Error(`usage: node tests/chaos/run.ts ${Object.keys(commands).join(" | ")}`);
  await command();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await pool.end();
}
