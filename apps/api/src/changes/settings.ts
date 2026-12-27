// The settings of a monitor that a connected app may change: the API's names, and the columns that hold them.
import type { MonitorRow } from "../monitors/views.js";

const MONITOR = {
  name: "name", target: "target", keyword: "keyword", keywordMode: "keyword_mode", expectStatus: "expect_status", intervalS: "interval_s",
  timeoutMs: "timeout_ms", regions: "regions", quorum: "quorum", failureThreshold: "failure_threshold",
  recoveryThreshold: "recovery_threshold", maxLatencyMs: "max_latency_ms", tlsWarnDays: "tls_warn_days", paused: "paused_at",
} as const;
const HEARTBEAT = { periodS: "period_s", cronExpr: "cron_expr", timezone: "timezone", graceS: "grace_s" } as const;
export const COLUMNS = { ...MONITOR, ...HEARTBEAT };

export type Setting = keyof typeof COLUMNS;
export const SETTINGS = Object.keys(COLUMNS) as Setting[];
export const MONITOR_SETTINGS = Object.keys(MONITOR) as (keyof typeof MONITOR)[];
/** These three are one setting: a period, or an expression with its zone. They change and go back together. */
export const SCHEDULE: Setting[] = ["periodS", "cronExpr", "timezone"];

/** On a cron job's own row. */
export const isHeartbeatSetting = (s: Setting): boolean => s in HEARTBEAT;

/** What the user reads in a message. */
export const LABELS: Record<Setting, string> = {
  name: "name", target: "address", keyword: "keyword", keywordMode: "keyword mode", expectStatus: "accepted status codes",
  intervalS: "interval", timeoutMs: "timeout", regions: "regions", quorum: "failing regions needed", failureThreshold: "failed rounds needed",
  recoveryThreshold: "good rounds needed", maxLatencyMs: "latency limit", tlsWarnDays: "certificate warning", paused: "paused or running",
  periodS: "schedule", cronExpr: "schedule", timezone: "schedule", graceS: "grace time",
};

export type ScheduleRow = { period_s: number | null; cron_expr: string | null; timezone: string; grace_s: number };

/** All settings of one monitor. The last four are null for one that isn't a cron job. */
export type Settings = {
  name: string; target: string | null; keyword: string | null; keywordMode: string | null; expectStatus: number[][];
  intervalS: number; timeoutMs: number; regions: string[]; quorum: number | null; failureThreshold: number; recoveryThreshold: number;
  maxLatencyMs: number | null; tlsWarnDays: number; paused: boolean;
  periodS: number | null; cronExpr: string | null; timezone: string | null; graceS: number | null;
};

export const settingsOf = (m: MonitorRow, h: ScheduleRow | null): Settings => ({
  name: m.name, target: m.target, keyword: m.keyword, keywordMode: m.keyword_mode, expectStatus: m.expect_status as number[][],
  intervalS: m.interval_s, timeoutMs: m.timeout_ms, regions: m.regions, quorum: m.quorum, failureThreshold: m.failure_threshold,
  recoveryThreshold: m.recovery_threshold, maxLatencyMs: m.max_latency_ms, tlsWarnDays: m.tls_warn_days, paused: m.paused_at !== null,
  periodS: h?.period_s ?? null, cronExpr: h?.cron_expr ?? null, timezone: h?.timezone ?? null, graceS: h?.grace_s ?? null,
});

/** A request to change some of them. Other fields of it are ignored. */
export type Patch = { [S in Setting]?: Settings[S] | undefined };

/** The settings after a request. A period replaces an expression and the other way round, as changeSchedule stores it. */
export function patched(old: Settings, patch: Patch): Settings {
  const given = Object.fromEntries(SETTINGS.filter((s) => patch[s] !== undefined).map((s) => [s, patch[s]]));
  const next = { ...old, ...given } as Settings;
  if (patch.periodS != null) return { ...next, cronExpr: null, timezone: "UTC" };
  if (patch.cronExpr != null) return { ...next, periodS: null };
  return next;
}

export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
