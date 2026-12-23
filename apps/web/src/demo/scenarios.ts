import type { DemoRound, DemoState } from "../api/types";

/** The break-it modes the API accepts (apps/api/src/demo/modes.ts). */
export const PANEL_MODES = [
  "healthy", "down_all", "down_region:fra", "down_region:iad", "down_region:sin", "slow:1500", "flaky:30", "tls_expired",
] as const;
export type PanelMode = (typeof PANEL_MODES)[number];

export type StepId = "regions" | "verdict" | "incident" | "alert" | "no_incident" | "no_alert" | "resolved" | "recovered" | "latency" | "tls" | "deploy";
export type Step = { id: StepId; label: string; done: boolean; at: string | null; note?: string };

/** The mode a demo deploy comes with. */
export const DEPLOY_MODE: PanelMode = "slow:1500";

/** How long after a click the panel keeps polling every 2 s. */
export const SCENARIO_WINDOW_MS = 90_000;

export const CITY: Record<string, string> = { fra: "Frankfurt", iad: "Virginia", sin: "Singapore" };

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
  const delivered = (event: "DOWN" | "RECOVERED") =>
    s.feed.find((f) => f.event === event && f.status === "DELIVERED" && Date.parse(f.createdAt) >= feedSince) ?? null;
  const r = regionOf(mode);
  const quiet = r ? QUIET_ROUNDS : FLAKY_ROUNDS;

  return expectedSteps(mode, s.deploy != null).map(({ id, label }): Step => {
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
      case "latency":
        return step(first((x) => all(x, (c) => (c.totalMs ?? 0) >= 1500)));
      case "tls":
        return step(first((x) => all(x, (c) => c.errorClass === "TLS_EXPIRED")));
      case "incident": {
        if (!inc || inc.status === "RESOLVED") return step(null);
        if (!incidentAfterClick) return step(inc.openedAt, { note: `already open since ${hhmm(inc.openedAt)}` });
        return step(inc.openedAt, mode === "tls_expired" && inc.summary ? { note: inc.summary } : {});
      }
      case "alert": {
        const row = delivered("DOWN");
        return step(row?.deliveredAt ?? null);
      }
      case "no_incident":
      case "no_alert": {
        const broke = id === "no_incident" ? incidentAfterClick : s.feed.some((f) => Date.parse(f.createdAt) >= since);
        if (broke) return { id, label, done: false, at: null, note: id === "no_incident" ? "an incident opened" : "an alert was sent" };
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
        return step(delivered("RECOVERED")?.deliveredAt ?? null);
      }
      default:
        return step(null);
    }
  }).map((st) => (now < since ? { ...st, done: false, at: null } : st));
}

/** 2 s while a scenario settles, then back to the 60 s safety net. */
export function demoRefetchInterval(s: DemoState | undefined, now: number): number {
  if (!s) return 60_000;
  return now - Date.parse(s.modeSince) < SCENARIO_WINDOW_MS ? 2000 : 60_000;
}
