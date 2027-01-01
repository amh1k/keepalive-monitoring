// Availability: the share of a monitor's rounds that passed. The status page, the dashboard, the monitor page and the
// MCP tools all count with what is here, so they can't disagree.
import { Prisma } from "../../generated/prisma/client.js";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { among, type Visible } from "./visible.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const LIST_DAYS = 30;
/** The first is the last 24 hours to the second. The others are UTC days, today included, as on the status page. */
const PERIODS = [["24h", 1], ["7d", 7], ["30d", 30], ["90d", 90]] as const;
export const PERIOD_NAMES = PERIODS.map(([name]) => name);
const MAX_DAYS = 90;

/** Percent with two decimals, rounded down: 100 means that nothing failed. Null without a round that has an answer. */
export const share = (passed: number, failed: number): number | null =>
  passed + failed === 0 ? null : Math.floor((passed * 10_000) / (passed + failed)) / 100;

/** When a period of `days` UTC days began; today is the last of them. */
export const utcDaysStart = (days: number): Prisma.Sql =>
  Prisma.sql`date_trunc('day', now(), 'UTC') - make_interval(hours => ${24 * (days - 1)}::int)`;

export type Availability = {
  /** Percent. Null: no round had an answer. */
  availability: number | null;
  passed: number; failed: number;
  /** Rounds that nobody answered. They are in none of the other numbers. */
  unknown: number;
  /** How much the data covers ("3 days", "5 hours") when that is less than the period; otherwise null. */
  covers: string | null;
};
export type PeriodAvailability = Availability & {
  period: (typeof PERIOD_NAMES)[number];
  /** Incidents that were open at some time in the period. */
  incidents: number;
  /** How long they lasted inside the period. Null for a cron job: nothing is known between two of its runs. */
  incidentMs: number | null;
};

const amount = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;

type Seen = {
  cron: boolean; createdAt: number; now: number; from: number;
  /** UTC days in the period; 1 is the last 24 hours. */
  days: number;
  /** Hours and UTC dates in it that have an answer, and the time of the first one (to the hour, rounded up). */
  hours: number; dates: number; firstAt: number | null;
};

export function covers(s: Seen): string | null {
  if (s.firstAt === null) return null;
  const inHours = (hours: number) => (hours < 1 ? "less than an hour" : amount(hours, "hour"));
  if (s.cron) {
    // Its runs can be days apart, so hours and days with a run say nothing. Only a new one covers less than the period.
    if (s.createdAt <= s.from) return null;
    const hours = Math.floor((s.now - s.firstAt) / HOUR_MS);
    return hours < 48 ? inHours(hours) : amount(Math.floor(hours / 24), "day");
  }
  // The newest hour may have no closed round yet.
  if (s.days === 1 ? s.hours >= 23 : s.dates >= s.days) return null;
  if (s.hours >= 48) return amount(s.dates, "day");
  return inHours(Math.min(s.hours, Math.floor((s.now - s.createdAt) / HOUR_MS)));
}

/** The last 30 days of each monitor the user has, by id: one query for the whole dashboard. */
export async function listUptime(deps: Deps, userId: string, monitors: Visible): Promise<Record<string, Availability>> {
  const rows = await deps.prisma.$queryRaw<{
    id: string; cron: boolean; created: number; now: number; from: number; passed: number; failed: number; unknown: number;
    hours: number; dates: number; first: number | null;
  }[]>`
    WITH mine AS MATERIALIZED (
      SELECT m.id, m.type, m.created_at FROM monitors m
      WHERE m.user_id = ${userId}::uuid AND m.deleted_at IS NULL ${among(monitors, Prisma.sql`m.id`)}
    ), counted AS (
      SELECT monitor_id, sum(up + degraded) AS passed, sum(down) AS failed, sum(unknown) AS unknown,
             count(*) FILTER (WHERE up + degraded + down > 0) AS hours,
             count(DISTINCT (bucket AT TIME ZONE 'UTC')::date) FILTER (WHERE up + degraded + down > 0) AS dates,
             min(bucket) FILTER (WHERE up + degraded + down > 0) AS first
      FROM uptime_1h
      WHERE monitor_id = ANY (ARRAY(SELECT id FROM mine)) AND bucket >= ${utcDaysStart(LIST_DAYS)}
      GROUP BY monitor_id
    )
    SELECT m.id::text AS id, m.type = 'HEARTBEAT' AS cron,
           (extract(epoch FROM m.created_at) * 1000)::float8 AS created,
           (extract(epoch FROM now()) * 1000)::float8 AS now,
           (extract(epoch FROM ${utcDaysStart(LIST_DAYS)}) * 1000)::float8 AS "from",
           coalesce(c.passed, 0)::float8 AS passed, coalesce(c.failed, 0)::float8 AS failed, coalesce(c.unknown, 0)::float8 AS unknown,
           coalesce(c.hours, 0)::int AS hours, coalesce(c.dates, 0)::int AS dates,
           (extract(epoch FROM c.first) * 1000)::float8 AS first
    FROM mine m LEFT JOIN counted c ON c.monitor_id = m.id`;
  return Object.fromEntries(rows.map((r) => [r.id, {
    availability: share(r.passed, r.failed), passed: r.passed, failed: r.failed, unknown: r.unknown,
    covers: covers({
      cron: r.cron, createdAt: r.created, now: r.now, from: r.from, days: LIST_DAYS, hours: r.hours, dates: r.dates,
      firstAt: r.first === null ? null : r.first + HOUR_MS,
    }),
  }]));
}

/** What the query of one monitor returns; times are Unix ms. */
export type RawUptime = {
  now: number; cron: boolean; created: number; paused: number | null;
  /** Hours since 1970, then the rounds of that hour that passed, failed and had no answer. At least the last 90 days. */
  hours: [number, number, number, number][];
  /** The rounds of the last 24 hours; `hours`: how many of these have an answer, counted back from now. */
  day: { passed: number; failed: number; unknown: number; hours: number; first: number | null };
  /** First failed round, and the end if there is one. */
  incidents: [number, number | null][];
};

/** Exported for tests. */
export function toUptime(raw: RawUptime): PeriodAvailability[] {
  const answered = new Set(raw.hours.filter(([, passed, failed]) => passed + failed > 0).map(([hour]) => hour));
  return PERIODS.map(([period, days]) => {
    const exact = days === 1;
    const from = exact ? raw.now - DAY_MS : Math.floor(raw.now / DAY_MS) * DAY_MS - (days - 1) * DAY_MS;
    let sum = { passed: raw.day.passed, failed: raw.day.failed, unknown: raw.day.unknown };
    let seen = { hours: raw.day.hours, dates: 0, firstAt: raw.day.first };
    if (!exact) {
      const within = raw.hours.filter(([hour]) => hour * HOUR_MS >= from);
      const withAnswer = within.filter(([, passed, failed]) => passed + failed > 0).map(([hour]) => hour);
      const total = (i: 1 | 2 | 3) => within.reduce((n, h) => n + h[i], 0);
      sum = { passed: total(1), failed: total(2), unknown: total(3) };
      seen = {
        hours: withAnswer.length, dates: new Set(withAnswer.map((h) => Math.floor(h / 24))).size,
        firstAt: withAnswer.length ? (Math.min(...withAnswer) + 1) * HOUR_MS : null,
      };
    }
    // An incident stays open while its monitor is paused, so its time ends at the pause.
    const open = raw.incidents.map(([start, end]) => [start, end ?? raw.paused ?? raw.now] as const).filter(([, end]) => end > from);
    return {
      period, availability: share(sum.passed, sum.failed), ...sum,
      covers: covers({ cron: raw.cron, createdAt: raw.created, now: raw.now, from, days, ...seen }),
      incidents: open.length,
      incidentMs: raw.cron ? null : open.reduce((ms, [start, end]) => ms + answeredMs(Math.max(start, from), end, answered), 0),
    };
  });
}

/**
 * From `start` to `end`, without the hours in which no round had an answer: an earlier pause inside an incident isn't
 * stored anywhere, but it leaves such hours.
 */
function answeredMs(start: number, end: number, answered: Set<number>): number {
  let ms = 0;
  for (let hour = Math.floor(start / HOUR_MS); hour * HOUR_MS < end; hour++) {
    if (answered.has(hour)) ms += Math.min(end, (hour + 1) * HOUR_MS) - Math.max(start, hour * HOUR_MS);
  }
  return Math.round(ms);
}

/** One monitor over 24 hours, 7, 30 and 90 days. The 24 hours are read from the rounds: the roll-up only knows whole hours. */
export async function getUptime(deps: Deps, userId: string, id: string): Promise<PeriodAvailability[]> {
  const [raw] = await deps.prisma.$queryRaw<RawUptime[]>`
    WITH mine AS MATERIALIZED (
      SELECT id, type, created_at, paused_at FROM monitors
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL
    )
    SELECT (extract(epoch FROM now()) * 1000)::float8 AS now, m.type = 'HEARTBEAT' AS cron,
           (extract(epoch FROM m.created_at) * 1000)::float8 AS created, (extract(epoch FROM m.paused_at) * 1000)::float8 AS paused,
           (SELECT coalesce(jsonb_agg(jsonb_build_array(floor(extract(epoch FROM u.bucket) / 3600), u.up + u.degraded, u.down, u.unknown)), '[]'::jsonb)
            FROM uptime_1h u
            WHERE u.monitor_id = ANY (ARRAY(SELECT id FROM mine)) AND u.bucket >= ${utcDaysStart(MAX_DAYS)}) AS hours,
           (SELECT jsonb_build_object(
                     'passed', count(*) FILTER (WHERE r.verdict IN ('UP', 'DEGRADED')), 'failed', count(*) FILTER (WHERE r.verdict = 'DOWN'),
                     'unknown', count(*) FILTER (WHERE r.verdict = 'UNKNOWN'),
                     'hours', count(DISTINCT floor(extract(epoch FROM now() - r.scheduled_at) / 3600)) FILTER (WHERE r.verdict <> 'UNKNOWN'),
                     'first', floor(extract(epoch FROM min(r.scheduled_at) FILTER (WHERE r.verdict <> 'UNKNOWN')) * 1000))
            FROM rounds r
            WHERE r.monitor_id = m.id AND r.scheduled_at > now() - INTERVAL '24 hours' AND r.closed_at IS NOT NULL) AS day,
           (SELECT coalesce(jsonb_agg(jsonb_build_array(
                     floor(extract(epoch FROM i.first_failure_at) * 1000), floor(extract(epoch FROM i.resolved_at) * 1000))), '[]'::jsonb)
            FROM incidents i
            WHERE i.monitor_id = m.id AND (i.resolved_at IS NULL OR i.resolved_at > ${utcDaysStart(MAX_DAYS)})) AS incidents
    FROM mine m`;
  if (!raw) throw new HttpError(404, "NOT_FOUND", "Monitor not found");
  return toUptime(raw);
}
