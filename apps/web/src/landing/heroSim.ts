/** The hero's simulated check rounds: what each city answers for the plugs pulled, and what the product makes of it. */
import type { VerdictName } from "../api/types";
import { REGIONS, type RegionId } from "./heroData";

/** What a visitor can switch off: a city's connection, or the example server itself. */
export type Plug = RegionId | "SRV";
export type Off = Readonly<Record<Plug, boolean>>;
export const ALL_ON: Off = { FRA: false, IAD: false, SIN: false, SRV: false };

export type Lane = {
  /** DNS, connect, TLS and first byte in ms. A lane that timed out has only the steps before it got stuck. */
  p: number[];
  total: number;
  timedOut?: boolean;
  /** The HTTP error the server answered with. */
  status?: number;
};
export type SimVerdict = Exclude<VerdictName, "UNKNOWN">;
export type Round = { lanes: Record<RegionId, Lane>; verdict: SimVerdict; text: string };

/** Typical step times of each city, in ms. */
const STEPS: Record<RegionId, number[]> = { FRA: [12, 24, 41, 105], IAD: [8, 14, 27, 47], SIN: [21, 61, 88, 73] };

export const failed = (l: Lane) => !!l.timedOut || !!l.status;
const names = (list: { name: string }[]) => list.map((r) => r.name).join(" and ");

/** One round for the plugs that are out. `vary` nudges each step time, so no two rounds look the same. */
export function makeRound(off: Off, vary: (ms: number) => number = (ms) => ms): Round {
  const answer = (id: RegionId): Lane => {
    const [dns, connect, tls, first] = STEPS[id].map(vary);
    const p = off[id] ? [dns] : off.SRV ? [dns, connect, tls, Math.round(first / 2)] : [dns, connect, tls, first];
    const total = p.reduce((a, b) => a + b, 0);
    return off[id] ? { p, total, timedOut: true } : off.SRV ? { p, total, status: 503 } : { p, total };
  };
  const lanes = { FRA: answer("FRA"), IAD: answer("IAD"), SIN: answer("SIN") };
  const bad = REGIONS.filter((r) => failed(lanes[r.id]));
  // The product's quorum for three cities: two failures.
  const verdict = bad.length >= 2 ? "DOWN" : bad.length === 1 ? "DEGRADED" : "UP";
  return { lanes, verdict, text: explain(lanes, bad) };
}

function explain(lanes: Record<RegionId, Lane>, bad: typeof REGIONS): string {
  if (bad.length === 0) {
    const ms = REGIONS.map((r) => lanes[r.id].total);
    return `All three cities reached it, in ${Math.min(...ms)} to ${Math.max(...ms)} ms.`;
  }
  if (bad.length === 1) {
    return `${bad[0].name} can't reach it. ${names(REGIONS.filter((r) => r !== bad[0]))} can, so no one is woken.`;
  }
  if (bad.length === 2) return `${names(bad)} can't reach it. Two of three is a majority, so the site counts as down.`;
  if (bad.every((r) => lanes[r.id].status)) return "All three cities got HTTP 503. That's a real outage.";
  return bad.every((r) => lanes[r.id].timedOut)
    ? "None of the three cities can reach it."
    : "None of the three cities got a good answer.";
}

export type Streak = { bad: number; good: number; alerted: boolean };
export const NO_STREAK: Streak = { bad: 0, good: 0, alerted: false };

/** Counts a round into the run so far, by the evaluator's default rule: two failed rounds alert, two others recover. */
export function countRound({ bad, good, alerted }: Streak, verdict: SimVerdict): { streak: Streak; note: string } {
  if (verdict === "DOWN") {
    const note = alerted
      ? "Still down. The first alert was enough, so no second one."
      : bad === 0
        ? "One failed round. A second in a row would send an alert."
        : "Two failed rounds in a row. An alert would go out now.";
    return { streak: { bad: bad + 1, good: 0, alerted: alerted || bad > 0 }, note };
  }
  const note = !alerted
    ? "No alert goes out."
    : good === 0
      ? "This round isn't down. A second in a row counts as recovered."
      : "Two in a row. A recovery message would go out.";
  return { streak: { bad: 0, good: good + 1, alerted: alerted && good === 0 }, note };
}

/** What a single finished round means, when no more rounds follow it. */
export const singleRoundNote = (verdict: SimVerdict) =>
  verdict === "DOWN" ? "Two failed rounds in a row like this one would send an alert." : "No alert goes out.";
