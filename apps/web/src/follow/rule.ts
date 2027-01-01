/**
 * How votes become a verdict, and verdicts an incident: the evaluator's Decide and Apply and the scheduler's default
 * quorum, repeated here so that the page can replay them. Both sides run the cases in proto/testdata/round_rules.json.
 */

export type Verdict = "UP" | "DEGRADED" | "DOWN" | "UNKNOWN";

/** `eligible`: false for a late answer, one from a probe with trouble of its own, and a probe that couldn't run. */
export type Vote = { ok: boolean; eligible: boolean };

export function decide(expected: number, quorum: number, votes: Vote[]): { verdict: Verdict; reporting: number; failures: number } {
  const counted = votes.filter((v) => v.eligible);
  const reporting = counted.length;
  const failures = counted.filter((v) => !v.ok).length;
  const verdict = reporting < Math.min(2, expected) ? "UNKNOWN" : failures >= quorum ? "DOWN" : failures > 0 ? "DEGRADED" : "UP";
  return { verdict, reporting, failures };
}

/** The quorum of a monitor that sets none. */
export const majority = (regions: number): number => Math.floor(regions / 2) + 1;

export type Thresholds = { failureThreshold: number; recoveryThreshold: number };
/** Rounds in a row that were Down, or not Down, and whether an incident is open. One of the two counts is always 0. */
export type Streak = { down: number; up: number; open: boolean };

/** Counts one more round. An Unknown round changes nothing, and a Degraded one counts as up. */
export function countRound(s: Streak, cfg: Thresholds, verdict: Verdict): Streak & { effect: "open" | "resolve" | null } {
  const { open } = s;
  if (verdict === "UNKNOWN") return { down: s.down, up: s.up, open, effect: null };
  const down = verdict === "DOWN" ? s.down + 1 : 0;
  const up = verdict === "DOWN" ? 0 : s.up + 1;
  if (!open && down >= cfg.failureThreshold) return { down, up, open: true, effect: "open" };
  if (open && up >= cfg.recoveryThreshold) return { down, up, open: false, effect: "resolve" };
  return { down, up, open, effect: null };
}

export type Counted = { v: Verdict; open: boolean; effect: "open" | "resolve" | null; after: Streak };

/**
 * A round and the closed rounds before it, oldest first, each with the counters after it. The counters come from the
 * verdicts. Where an incident was open comes from what is stored with this round; only an incident that was over
 * before it is worked out from the count.
 */
export function countedRounds(
  round: {
    verdict: Verdict | null;
    before: { scheduledAt: string; verdict: Verdict }[];
    incident: { openedAt: string; openedHere: boolean; resolvedHere: boolean } | null;
  },
  cfg: Thresholds,
): Counted[] {
  const past = [...round.before].reverse();
  const { incident } = round;
  const wasOpen = incident !== null && !incident.openedHere;
  // The round that opened it: the last Down round due before that moment. Further back than the list: -1.
  const opener = wasOpen ? past.findLastIndex((b) => b.verdict === "DOWN" && Date.parse(b.scheduledAt) <= Date.parse(incident.openedAt)) : past.length;
  let s: Streak = { down: 0, up: 0, open: false };
  const cells = past.map((b, i): Counted => {
    const { effect, ...next } = countRound(s, cfg, b.verdict);
    s = next;
    if (wasOpen && i >= opener) {
      s = { ...next, open: true };
      return { v: b.verdict, open: true, effect: i === opener ? "open" : null, after: s };
    }
    return { v: b.verdict, open: next.open || effect === "resolve", effect, after: next };
  });
  // The count says an incident was still open when the stored one opened, or when there was none: don't show a guess.
  const stale = cells.slice(0, Math.max(0, opener)).at(-1)?.after.open === true;
  const shown = stale ? cells.map((c, i) => (i < opener ? { ...c, open: false, effect: null, after: { ...c.after, open: false } } : c)) : cells;
  if (round.verdict === null) return shown;
  const before = { down: shown.at(-1)?.after.down ?? 0, up: shown.at(-1)?.after.up ?? 0, open: wasOpen };
  const { down, up } = countRound(before, cfg, round.verdict);
  return [
    ...shown,
    {
      v: round.verdict,
      open: incident !== null,
      effect: incident?.openedHere ? "open" : incident?.resolvedHere ? "resolve" : null,
      after: { down, up, open: incident !== null && !incident.resolvedHere },
    },
  ];
}

/**
 * The counters after these verdicts, newest first as the API sends them. They start from nothing, so a run that is
 * longer than the list counts only what is in it, and `open` is a guess until the list holds a run that reaches a
 * threshold. Whether an incident was really open is in the round's `incident`.
 */
export function streakBefore(verdicts: Verdict[], cfg: Thresholds): Streak {
  return verdicts.reduceRight<Streak>((s, v) => {
    const { down, up, open } = countRound(s, cfg, v);
    return { down, up, open };
  }, { down: 0, up: 0, open: false });
}
