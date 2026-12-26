// Which changes can hide an outage: those of a connected app are mailed to the user (docs/PRODUCT_SPEC.md 4.13).
import { SCHEDULE, sameValue, type Settings } from "./settings.js";

export const REASONS = [
  "paused", "target", "keyword", "expectStatus", "regions", "quorum", "failureThreshold", "intervalS", "timeoutMs", "maxLatencyMs",
  "recoveryThreshold", "tlsWarnDays", "schedule", "graceS",
] as const;
export type Reason = (typeof REASONS)[number];

/** Failing regions needed for DOWN. Without a number it is a majority, as in the scheduler. */
const needed = (s: Settings): number => s.quorum ?? Math.floor(s.regions.length / 2) + 1;

const accepts = (ranges: number[][], code: number): boolean => ranges.some(([from, to]) => code >= from! && code <= to!);

function acceptsMore(old: number[][], now: number[][]): boolean {
  for (let code = 100; code <= 599; code++) if (accepts(now, code) && !accepts(old, code)) return true;
  return false;
}

/** By any amount: a limit such as "doubled" could be passed in small steps. */
export function hidesOutages(old: Settings, now: Settings): Reason[] {
  const changed = (...settings: (keyof Settings)[]) => settings.some((s) => !sameValue(old[s], now[s]));
  const tests: Record<Reason, boolean> = {
    paused: now.paused && !old.paused,
    target: changed("target"),
    keyword: changed("keyword", "keywordMode"),
    expectStatus: acceptsMore(old.expectStatus, now.expectStatus),
    regions: old.regions.some((r) => !now.regions.includes(r)),
    quorum: needed(now) > needed(old),
    failureThreshold: now.failureThreshold > old.failureThreshold,
    intervalS: now.intervalS > old.intervalS,
    timeoutMs: now.timeoutMs > old.timeoutMs,
    maxLatencyMs: old.maxLatencyMs !== null && (now.maxLatencyMs === null || now.maxLatencyMs > old.maxLatencyMs),
    // Lower ends an incident early. Higher keeps an old one open, and while one is open no new alert is sent.
    recoveryThreshold: changed("recoveryThreshold"),
    tlsWarnDays: now.tlsWarnDays < old.tlsWarnDays,
    // Each change starts the wait for the next ping again.
    schedule: changed(...SCHEDULE),
    graceS: changed("graceS"),
  };
  return REASONS.filter((r) => tests[r]);
}
