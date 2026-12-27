import { skipped } from "../api/skipped";
import type { DemoRound, DemoState } from "../api/types";

/** The break-it modes the API accepts (apps/api/src/demo/modes.ts). */
export const PANEL_MODES = [
  "healthy", "down_all", "down_region:fra", "down_region:iad", "down_region:sin", "slow:1500", "flaky:30", "tls_expired",
] as const;
export type PanelMode = (typeof PANEL_MODES)[number];

export type StepId = "regions" | "verdict" | "incident" | "alert" | "no_incident" | "no_alert" | "resolved" | "recovered" | "latency" | "tls" | "deploy" | "slowdown";
export type Step = { id: StepId; label: string; done: boolean; at: string | null; note?: string };

/** The mode a demo deploy comes with. */
export const DEPLOY_MODE: PanelMode = "slow:1500";

/** How long after a click the panel keeps polling every 2 s. */
export const SCENARIO_WINDOW_MS = 90_000;

export const CITY: Record<string, string> = { fra: "Frankfurt", iad: "Virginia", sin: "Singapore" };

/** Normal checks needed before a slowdown can be found (apps/api/src/demo/modes.ts). */
export const NORMAL_CHECKS = 5;

/** Clean rounds needed before "no incident" / "no alert" count as observed. */
const QUIET_ROUNDS = 3;
const FLAKY_ROUNDS = 6;

const regionOf = (mode: PanelMode) => (mode.startsWith("down_region:") ? mode.slice("down_region:".length) : null);

export function expectedSteps(mode: PanelMode, deployed = false): Pick<Step, "id" | "label">[] {
  const r = regionOf(mode);
  if (r) {
    return [
      { id: "regions", label: `${CITY[r] ?? r} fails` },
      { id: "verdict", label: "verdict Degraded" },
      { id: "no_incident", label: "no incident" },
      { id: "no_alert", label: "no alert" },
    ];
  }
  switch (mode) {
    case "down_all":
      return [
        { id: "regions", label: "all three fail" },
        { id: "verdict", label: "verdict Down" },
        { id: "incident", label: "incident opens" },
        { id: "alert", label: "one alert in the feed" },
      ];
    case "healthy":
      return [
        { id: "regions", label: "all three pass" },
        { id: "resolved", label: "incident resolves" },
        { id: "recovered", label: "Recovered alert in the feed" },
      ];
    case "slow:1500":
      return [
        ...(deployed ? [{ id: "deploy" as const, label: "the deploy appears on the chart" }] : []),
        { id: "latency", label: "every city about 1.5 s slower" },
        { id: "verdict", label: "verdict stays Up" },
      ];
    case "flaky:30":
      return [
        { id: "regions", label: "now and then one city fails" },
        { id: "no_incident", label: "no incident" },
      ];
    case "tls_expired":
      return [
        { id: "tls", label: "certificate expired in every city" },
        { id: "incident", label: "incident with the diagnosis" },
        { id: "alert", label: "alert in the feed" },
      ];
    default:
      return [];
  }
}

const hhmm = (iso: string) => new Date(iso).toISOString().slice(11, 16);
const failures = (r: DemoRound) => Object.values(r.regions).filter((c) => !c.ok).length;
const all = (r: DemoRound, f: (c: DemoRound["regions"][string]) => boolean) =>
  Object.keys(r.regions).length >= 3 && Object.values(r.regions).every(f);

/**
 * What the demo state shows of each expected step. Only rounds scheduled at or after the click
 * (modeSince) count, so a DOWN round from before "Fail everywhere" never ticks its box.
 */
export function observe(mode: PanelMode, s: DemoState, now: number): Step[] {
  const since = Date.parse(s.modeSince);
  const rounds = s.rounds
    .filter((r) => Date.parse(r.scheduledAt) >= since)
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
  const first = (f: (r: DemoRound) => boolean) => rounds.find(f)?.scheduledAt ?? null;
  const inc = s.incident;
  const incidentAfterClick = inc != null && Date.parse(inc.openedAt) >= since;
  const feedSince = inc && !incidentAfterClick && inc.resolvedAt == null ? Math.min(since, Date.parse(inc.openedAt)) : since;
  /** The step of an alert that is delivered, or listed in the feed without being sent. */
  const listed = (event: "DOWN" | "RECOVERED"): [at: string | null, extra?: Partial<Step>] => {
    const row = s.feed.find((f) => f.event === event && (f.status === "DELIVERED" || skipped(f)) && Date.parse(f.createdAt) >= feedSince);
    const skip = row && skipped(row);
    return skip ? [row.createdAt, { note: skip.why ? `not sent, ${skip.why}` : "not sent" }] : [row?.deliveredAt ?? null];
  };
  const r = regionOf(mode);
  const quiet = r ? QUIET_ROUNDS : FLAKY_ROUNDS;

  const steps = expectedSteps(mode, s.deploy != null);
  if (mode === DEPLOY_MODE && s.detection) {
    steps.push({ id: "slowdown", label: s.deploy ? "the slowdown is found, and names the deploy" : "the slowdown is found" });
  }
  return steps.map(({ id, label }): Step => {
    const step = (at: string | null, extra: Partial<Step> = {}): Step => ({ id, label, done: at != null, at, ...extra });
    switch (id) {
      case "regions": {
        if (r) return step(first((x) => x.regions[r]?.ok === false));
        if (mode === "down_all") return step(first((x) => failures(x) >= 3));
        if (mode === "healthy") return step(first((x) => Object.keys(x.regions).length > 0 && failures(x) === 0));
        // flaky: report after six rounds how often exactly one city failed.
        const singles = rounds.slice(0, FLAKY_ROUNDS).filter((x) => failures(x) === 1).length;
        const seen = Math.min(rounds.length, FLAKY_ROUNDS);
        return rounds.length >= FLAKY_ROUNDS
          ? step(rounds[FLAKY_ROUNDS - 1]!.scheduledAt, { note: `${singles} single-city failures in ${FLAKY_ROUNDS} rounds` })
          : step(null, { note: `${seen} of ${FLAKY_ROUNDS} rounds` });
      }
      case "verdict": {
        const want = r ? "DEGRADED" : mode === "slow:1500" ? "UP" : "DOWN";
        return step(first((x) => x.verdict === want));
      }
      case "deploy":
        return step(s.deploy?.deployedAt ?? null, s.deploy ? { note: `${s.deploy.service} ${s.deploy.version}` } : {});
      case "slowdown": {
        const d = s.detection!;
        if (d.slowdown) {
          const by = d.slowdown.deploy;
          if (s.deploy && by?.version !== s.deploy.version) return step(null, { note: "found, without naming the deploy" });
          return step(d.slowdown.detectedAt, s.deploy && by ? { note: `${by.service} ${by.version}` } : {});
        }
        if (d.normalChecks < NORMAL_CHECKS) return step(null, { note: `only ${d.normalChecks} of the ${NORMAL_CHECKS} normal checks it needs ran before` });
        return step(null, { note: d.foundBefore ? "takes longer after an earlier slowdown" : "after about 5 slow checks" });
      }
      case "latency":
        return step(first((x) => all(x, (c) => (c.totalMs ?? 0) >= 1500)));
      case "tls":
        return step(first((x) => all(x, (c) => c.errorClass === "TLS_EXPIRED")));
      case "incident": {
        if (!inc || inc.status === "RESOLVED") return step(null);
        if (!incidentAfterClick) return step(inc.openedAt, { note: `already open since ${hhmm(inc.openedAt)}` });
        return step(inc.openedAt, mode === "tls_expired" && inc.summary ? { note: inc.summary } : {});
      }
      case "alert":
        return step(...listed("DOWN"));
      case "no_incident":
      case "no_alert": {
        const alerts = s.feed.filter((f) => Date.parse(f.createdAt) >= since);
        const broke = id === "no_incident" ? incidentAfterClick : alerts.length > 0;
        const what = alerts.every(skipped) ? "an alert was created, but not sent" : "an alert was sent";
        if (broke) return { id, label, done: false, at: null, note: id === "no_incident" ? "an incident opened" : what };
        if (rounds.length >= quiet) {
          const note = r && id === "no_alert" ? "a monitor in one city would have sent an alert" : undefined;
          return step(rounds[quiet - 1]!.scheduledAt, note ? { note } : {});
        }
        return step(null, { note: `${rounds.length} of ${quiet} rounds, nothing sent` });
      }
      case "resolved": {
        if (!inc) return { id, label: "nothing to recover", done: true, at: s.modeSince };
        return step(inc.resolvedAt && Date.parse(inc.resolvedAt) >= since ? inc.resolvedAt : null);
      }
      case "recovered": {
        if (!inc) return { id, label, done: true, at: s.modeSince, note: "no incident, so no alert" };
        return step(...listed("RECOVERED"));
      }
      default:
        return step(null);
    }
  }).map((st) => (now < since ? { ...st, done: false, at: null } : st));
}

/** What the demo needs before it can find a slowdown, as a sentence. Empty while a slow mode runs: the steps say it. */
export function beforeSlowdown(s: DemoState): string {
  const d = s.detection;
  if (!d || s.mode === DEPLOY_MODE) return "";
  const few = d.normalChecks < NORMAL_CHECKS;
  if (d.foundBefore || (few && d.slowSeen)) {
    return "This demo already had slow answers, and they are now part of what counts as usual. Finding the next slowdown can take an hour of normal checks or longer.";
  }
  return few
    ? `Finding a slowdown needs ${NORMAL_CHECKS} normal checks first (${d.normalChecks} of ${NORMAL_CHECKS}). Restore runs 4 in about 30 s.`
    : `${NORMAL_CHECKS} normal checks have run, so a slowdown can be found.`;
}

/** 2 s while a scenario settles, then back to the 60 s safety net. */
export function demoRefetchInterval(s: DemoState | undefined, now: number): number {
  if (!s) return 60_000;
  return now - Date.parse(s.modeSince) < SCENARIO_WINDOW_MS ? 2000 : 60_000;
}
