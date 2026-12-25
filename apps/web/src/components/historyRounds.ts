/**
 * The rounds the dashboard's squares show: the history call and the live stream put together.
 * Both can bring the same round, in any order, and either can miss an answer that the other has.
 */
import type { HistoryRound } from "../api/types";
import type { LiveUpdate } from "../gen/keepalive/v1/events_pb";
import { CRON_REGION, NOT_JUDGED } from "./cron";

/** Each city's answer in one round: true for passed. A city that has not answered is missing; null is a cron job's run that was not judged. */
type Answers = Readonly<Record<string, boolean | null>>;
/** One monitor's live answers by the round's scheduled time (ms). */
export type LiveRounds = ReadonlyMap<number, Answers>;
export type LiveByMonitor = Readonly<Record<string, LiveRounds>>;
/** `closed`: the history has it and names every city that was asked, null for no answer. Otherwise more may come. */
export type WeaveRound = { at: number; answers: Readonly<Record<string, boolean | null>>; closed: boolean };

/** Live rounds kept per monitor: as many as the history call can return. */
export const LIVE_KEEP = 60;

/** Adds a message's answers. A round's first answer from a city stands, as it does in the database. */
export function addLiveAnswers(live: LiveByMonitor, u: LiveUpdate): LiveByMonitor {
  const before: LiveRounds = live[u.monitorId] ?? new Map();
  const rounds = new Map(before);
  let changed = false;
  for (const { result } of u.results) {
    const at = Number(result?.scheduledAtMs ?? 0);
    if (!result?.region || !at || rounds.get(at)?.[result.region] !== undefined) continue;
    rounds.set(at, { ...rounds.get(at), [result.region]: result.region === CRON_REGION && result.errorClass === NOT_JUDGED ? null : result.ok });
    changed = true;
  }
  if (!changed) return live;
  if (rounds.size > LIVE_KEEP) {
    for (const at of [...rounds.keys()].sort((a, b) => a - b).slice(0, -LIVE_KEEP)) rounds.delete(at);
  }
  return { ...live, [u.monitorId]: rounds };
}

/** The history's answers, plus any that came live for a city it has none from. */
const withLate = (known: WeaveRound["answers"], live: Answers): WeaveRound["answers"] => {
  const all = { ...known };
  for (const [city, ok] of Object.entries(live)) all[city] ??= ok;
  return all;
};

/** The newest `max` rounds, oldest first. Each round is there once, with every answer known from either side. */
export function mergeHistory(past: HistoryRound[] | undefined, live: LiveRounds | undefined, max: number): WeaveRound[] {
  const rounds = new Map<number, WeaveRound>();
  let oldest = Infinity;
  for (const r of past ?? []) {
    const at = Date.parse(r.scheduledAt);
    oldest = Math.min(oldest, at);
    rounds.set(at, { at, answers: r.verdict === "UNKNOWN" && CRON_REGION in r.regions ? { [CRON_REGION]: null } : r.regions, closed: true });
  }
  for (const [at, answers] of live ?? []) {
    const known = rounds.get(at);
    if (known) rounds.set(at, { ...known, answers: withLate(known.answers, answers) });
    // A late answer for a round before the history: the round's other answers are not known here.
    else if (oldest === Infinity || at > oldest) rounds.set(at, { at, answers, closed: false });
  }
  return [...rounds.values()].sort((a, b) => a.at - b.at).slice(-max);
}

/** One letter per lane: passed, failed, silent (did not answer), waiting, or "_" for a city that was not asked. */
export type Column = { at: number; cells: string; closed: boolean };

/**
 * The squares of each round, one per lane. A finished round names the cities it asked. One still running
 * waits for the cities the monitor is checked from now (`current`).
 */
export function columnsOf(rounds: WeaveRound[], lanes: string[], current: string[]): Column[] {
  return rounds.map((r) => ({
    at: r.at,
    closed: r.closed,
    cells: lanes
      .map((city) => {
        const ok = r.answers[city];
        if (ok != null) return ok ? "p" : "f";
        if (ok === null) return "s";
        if (r.closed) return "_";
        return current.includes(city) ? "w" : "_";
      })
      .join(""),
  }));
}

/** The squares as one sentence, over the newest `max` finished rounds, or a cron job's `runs`. */
export function summarize(columns: Column[], max: number, runs = false): string {
  const done = columns.filter((c) => !c.cells.includes("w")).slice(-max);
  const n = done.length;
  if (n === 0) return runs ? "No runs in the last two days." : "No finished rounds in the last two days.";
  const failed = done.filter((c) => c.cells.includes("f")).length;
  const missing = done.filter((c) => !c.cells.includes("f") && c.cells.includes("s")).length;
  const good = n - failed - missing;
  const parts = [
    good > 0 && `${good} good`,
    failed > 0 && `${failed} ${runs ? "missed or failed" : "with a failed answer"}`,
    missing > 0 && `${missing} ${runs ? "not judged" : "with a missing answer"}`,
  ].filter(Boolean);
  return `${n === 1 ? `Last ${runs ? "run" : "round"}` : `Last ${n} ${runs ? "runs" : "rounds"}`}: ${good < n ? parts.join(", ") : n === 1 ? "good" : "all good"}.`;
}
