/** What cron job monitors have in common: their one "region", their periods and the words for a run. */
import type { Heartbeat, Incident, RoundRow } from "../api/types";
import { formatDuration, utcTime } from "./StatusCell";

/** The region of every cron job result. It is a name for the pipeline, not a city, and is never shown. */
export const CRON_REGION = "hb";
const MISSED = "HEARTBEAT_MISSED";
const FAILED = "HEARTBEAT_FAILED";
/** A run is not judged when our own ping address was down around its deadline. It says nothing about the job. */
export const NOT_JUDGED = "PROBE_UNAVAILABLE";

export const isPing = (r: { region: string; ok: boolean; errorClass: string | null }) =>
  r.region === CRON_REGION && (r.ok || r.errorClass === FAILED);

const MIN = 60;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const PERIODS_S = [MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 4 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY];
export const GRACES_S = [0, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 6 * HOUR, 12 * HOUR, DAY];

/** "1 day", "90 minutes", "45 seconds": in the largest unit that fits evenly. */
export function amount(s: number): string {
  const [n, unit] = s >= DAY && s % DAY === 0 ? [s / DAY, "day"] : s >= HOUR && s % HOUR === 0 ? [s / HOUR, "hour"] : s >= MIN && s % MIN === 0 ? [s / MIN, "minute"] : [s, "second"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** "every day", "every 5 minutes". */
export const every = (s: number) => `every ${amount(s).replace(/^1 /, "")}`;

/** "every day", or the cron expression with its time zone. */
export function scheduleText(h: Pick<Heartbeat, "periodS" | "cronExpr" | "timezone">): string {
  if (h.cronExpr !== null) return `${h.cronExpr} (${h.timezone})`;
  return h.periodS !== null ? every(h.periodS) : "not set";
}

/** As the API stores an expression. */
export const cleanCron = (expr: string) => expr.replace(/[ \t]+/g, " ").trim();

/** What is wrong with the form of an expression, as the API checks it; null when nothing is. Its values are the scheduler's to judge. */
export function cronProblem(expr: string): string | null {
  const e = cleanCron(expr);
  if (e.length > 100) return "A cron expression has at most 100 characters";
  if (e !== "" && !/^[0-9A-Za-z*/, -]+$/.test(e)) return "A cron expression can only have letters, digits, spaces and * / , -";
  return e.split(" ").length === 5 ? null : "A cron expression has five fields: minute, hour, day of the month, month and day of the week";
}

/** Sunday written as 7, as many crontabs allow and the scheduler doesn't. */
export const sundayAs7 = (expr: string) => /(^|[,-])7($|[,-])/.test(cleanCron(expr).split(" ")[4] ?? "");

/** The browser's time zone, or UTC when it gives none that the API would take. */
export function browserZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone as string | undefined;
  return zone && zone !== "Etc/Unknown" && /^[A-Z][A-Za-z_]+(\/[A-Z][A-Za-z0-9_+-]*){1,2}$/.test(zone) ? zone : "UTC";
}

/** UTC, then every zone this browser lists, and `also` where the list has them under another name. */
export function timeZones(...also: string[]): string[] {
  const names = new Set([...(Intl.supportedValuesOf?.("timeZone") ?? []), ...also]);
  names.delete("UTC");
  return ["UTC", ...[...names].sort()];
}

/** "Wednesday, 16 December, 03:00" in a time zone; null when this browser doesn't know the zone. */
export function zonedWhen(iso: string, timeZone: string, now: number): string | null {
  try {
    const format = new Intl.DateTimeFormat("en-GB", {
      timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    const read = (t: number) => Object.fromEntries(format.formatToParts(t).map((p) => [p.type, p.value]));
    const at = read(Date.parse(iso));
    const year = at.year === read(now).year ? "" : ` ${at.year}`;
    return `${at.weekday}, ${at.day} ${at.month}${year}, ${at.hour}:${at.minute}`;
  } catch {
    return null;
  }
}

/** The crontab time for a period, or null when a crontab can't run a job that often, evenly. */
export function cronTime(periodS: number): string | null {
  const min = periodS / MIN;
  const h = periodS / HOUR;
  if (min === 1) return "* * * * *";
  if (min < 60) return Number.isInteger(60 / min) && Number.isInteger(min) ? `*/${min} * * * *` : null;
  if (h === 1) return "0 * * * *";
  if (h < 24) return Number.isInteger(24 / h) && Number.isInteger(h) ? `0 */${h} * * *` : null;
  if (periodS === DAY) return "0 3 * * *";
  return periodS === 7 * DAY ? "0 3 * * 1" : null;
}

/** The line to paste. The path stands for the user's own command. */
export function pingCommand(h: Pick<Heartbeat, "periodS" | "cronExpr"> | null | undefined, url: string): string {
  const time = h?.cronExpr ?? (h?.periodS != null ? cronTime(h.periodS) : null);
  return `${time ? `${time}  ` : ""}/opt/backup.sh && curl -fsS -m 10 --retry 5 -o /dev/null ${url}`;
}

/** "3 days 4 h", "22 h 4 min", "less than a minute": whole minutes, for a time that is read once a minute. */
export function roughly(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "less than a minute";
  if (min < 24 * 60) return formatDuration(min * 60_000);
  const days = Math.floor(min / (24 * 60));
  const h = Math.floor((min % (24 * 60)) / 60);
  return `${days} ${days === 1 ? "day" : "days"}${h > 0 ? ` ${h} h` : ""}`;
}

export type Run = { look: "ok" | "fail" | "none"; word: string; text: string };

/**
 * One run in words. The class says why it failed. It is missing for a result that is gone, or from an older API.
 */
export function runOf(r: RoundRow, errorClass: string | null | undefined): Run {
  const at = `${utcTime(r.scheduledAt).slice(0, 5)} UTC`;
  switch (r.verdict) {
    case "UP":
      return { look: "ok", word: "Succeeded", text: "" };
    case "UNKNOWN":
      return { look: "none", word: "Not judged", text: `We couldn't receive pings around ${at}, so this run wasn't judged then.` };
    case "DOWN":
    case "DEGRADED":
      if (errorClass === MISSED) return { look: "fail", word: "Missed", text: `No ping by ${at}.` };
      if (errorClass === FAILED) return { look: "fail", word: "Failed", text: `The job reported a failure at ${at}.` };
      return { look: "fail", word: "Missed or failed", text: "" };
    case null:
      return { look: "none", word: "No data", text: "" };
  }
}

/* ---------- incidents ---------- */

type Cause = Pick<Incident, "errorClass" | "failingRegions">;

/** What opened a cron job's incident; null for any other monitor's. */
export function cronCause(inc: Cause): "missed" | "failed" | null {
  if (inc.errorClass === FAILED) return "failed";
  return inc.errorClass === MISSED || inc.failingRegions.includes(CRON_REGION) ? "missed" : null;
}

export const CAUSE = { missed: "no ping came in time", failed: "the job reported a failure" } as const;
export const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
