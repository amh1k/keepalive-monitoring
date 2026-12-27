// Which changes can hide an outage: those of a connected app are mailed to the user (docs/PRODUCT_SPEC.md 4.13).
import { SCHEDULE, sameValue, type Settings } from "./settings.js";

export const REASONS = [
  "paused", "target", "keyword", "expectStatus", "regions", "quorum", "failureThreshold", "intervalS", "timeoutMs", "maxLatencyMs",
  "recoveryThreshold", "tlsWarnDays", "schedule", "graceS",
] as const;
export type Reason = (typeof REASONS)[number];

/** What a mail can say. A new name hides nothing, but the user may not recognise the monitor in an alert. */
export const MAILED = [...REASONS, "name"] as const;
export type Mailed = (typeof MAILED)[number];

/** These end the checks of what the user wanted checked, so their mail skips the limit per day (notifier/store.ts). */
export const isUrgent = (what: readonly Mailed[]): boolean => what.includes("paused") || what.includes("target");

/** Failing regions needed for DOWN. Without a number it is a majority, as in the scheduler. */
const needed = (s: Settings): number => s.quorum ?? Math.floor(s.regions.length / 2) + 1;

const accepts = (ranges: number[][], code: number): boolean => ranges.some(([from, to]) => code >= from! && code <= to!);

function acceptsOthers(old: number[][], now: number[][]): boolean {
  for (let code = 100; code <= 599; code++) if (accepts(now, code) !== accepts(old, code)) return true;
  return false;
}

/**
 * By any amount: a limit such as "doubled" could be passed in small steps. What decides whether a check passes counts
 * in both directions: a rule that can't be met keeps an incident open, and while one is open no new alert is sent.
 */
export function hidesOutages(old: Settings, now: Settings): Reason[] {
  const changed = (...settings: (keyof Settings)[]) => settings.some((s) => !sameValue(old[s], now[s]));
  const tests: Record<Reason, boolean> = {
    paused: now.paused && !old.paused,
    target: changed("target"),
    keyword: changed("keyword", "keywordMode"),
    expectStatus: acceptsOthers(old.expectStatus, now.expectStatus),
    regions: changed("regions"),
    quorum: needed(now) !== needed(old),
    failureThreshold: now.failureThreshold > old.failureThreshold,
    intervalS: now.intervalS > old.intervalS,
    timeoutMs: changed("timeoutMs"),
    maxLatencyMs: changed("maxLatencyMs"),
    // Lower ends an incident early.
    recoveryThreshold: changed("recoveryThreshold"),
    tlsWarnDays: now.tlsWarnDays < old.tlsWarnDays,
    // Each change starts the wait for the next ping again.
    schedule: changed(...SCHEDULE),
    graceS: changed("graceS"),
  };
  return REASONS.filter((r) => tests[r]);
}
