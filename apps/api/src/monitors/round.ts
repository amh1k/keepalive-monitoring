// One stored round with everything that came of it: its results, the rounds before it, and the incident and alerts.
import { Prisma } from "../../generated/prisma/client.js";
import { type AlertStatus, publicStatus } from "../alerts/status.js";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { assertOwned } from "./service.js";

/**
 * How many earlier rounds are enough to rebuild the counters. A threshold is at most 10, so 10 rounds with a
 * verdict always decide; UNKNOWN rounds hold the counters and take places too, which the other 20 are for.
 */
export const BEFORE_LIMIT = 30;
/** Rounds of one commit are at most this far apart: the scheduler stops appending to a backlog after 12 hours. */
const COMMIT_SPAN_MS = 13 * 3600 * 1000;

type Verdict = "UP" | "DEGRADED" | "DOWN" | "UNKNOWN";
type Counters = { down: number; up: number; open: boolean };
type Thresholds = { failureThreshold: number; recoveryThreshold: number };

/** The evaluator's Apply (state.go), only the counters. Shared cases: proto/testdata/round_rules.json. */
export function countRound(s: Counters, t: Thresholds, verdict: Verdict): Counters & { effect: "open" | "resolve" | null } {
  if (verdict === "UNKNOWN") return { ...s, effect: null };
  const down = verdict === "DOWN" ? s.down + 1 : 0;
  const up = verdict === "DOWN" ? 0 : s.up + 1;
  if (down >= t.failureThreshold && !s.open) return { down, up, open: true, effect: "open" };
  if (up >= t.recoveryThreshold && s.open) return { down, up, open: false, effect: "resolve" };
  return { down, up, open: s.open, effect: null };
}

/** `openedNow`, `resolvedNow`: written by the commit that closed the round. */
export type CommitIncident = { id: string; openedNow: boolean; resolvedNow: boolean };

/**
 * Which round of one commit opened and resolved each incident, as places in `verdicts` (oldest first). Null: in
 * another commit. With several rounds the evaluator's count is repeated. A threshold may have changed since, and
 * then the count can miss a change that is stored: it goes to the last round that could have made it.
 */
export function placeIncidents(
  incidents: CommitIncident[], verdicts: Verdict[], before: Omit<Counters, "open">, t: Thresholds,
): Map<string, { opened: number | null; resolved: number | null }> {
  const places = new Map(incidents.map((i) => [i.id, { opened: null as number | null, resolved: null as number | null }]));
  let current = incidents.find((i) => !i.openedNow);
  // One that is over already was opened before one that isn't.
  const fresh = incidents.filter((i) => i.openedNow).sort((a, b) => Number(b.resolvedNow) - Number(a.resolvedNow));
  let s: Counters = { ...before, open: current !== undefined };
  verdicts.forEach((verdict, at) => {
    const next = countRound(s, t, verdict);
    s = next;
    if (next.effect === "open" && (current = fresh.shift())) places.get(current.id)!.opened = at;
    if (next.effect === "resolve" && current?.resolvedNow) places.get(current.id)!.resolved = at;
  });
  for (const i of incidents) {
    const p = places.get(i.id)!;
    if (i.openedNow) p.opened ??= verdicts.lastIndexOf("DOWN");
    if (i.resolvedNow) p.resolved ??= verdicts.findLastIndex((v) => v === "UP" || v === "DEGRADED");
  }
  return places;
}

/** The counters after these rounds, newest first. */
function countersAfter(verdicts: Verdict[]): { down: number; up: number } {
  const decided = verdicts.filter((v) => v !== "UNKNOWN").map((v) => v === "DOWN");
  const turn = decided.findIndex((d) => d !== decided[0]);
  const run = turn < 0 ? decided.length : turn;
  return decided[0] ? { down: run, up: 0 } : { down: 0, up: run };
}

type RoundRow = {
  scheduled_at: Date; dispatched_at: Date | null; deadline_at: Date; closed_at: Date | null; close_reason: string | null;
  expected_regions: string[]; quorum: number; verdict: Verdict | null; reporting: number | null; failures: number | null;
  closed_exact: string | null;
};
type PastRound = { scheduled_at: Date; verdict: Verdict };
type IncidentRow = {
  id: string; status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED"; first_failure_at: Date; opened_at: Date; resolved_at: Date | null;
  opened_now: boolean; resolved_now: boolean;
};
type AlertRow = {
  channel_type: string; channel_name: string; event: "DOWN" | "RECOVERED"; status: Exclude<AlertStatus, "SKIPPED">;
  last_error: string | null; queued_at: Date; delivered_at: Date | null; attempts: number;
};

const notFound = () => new HttpError(404, "NOT_FOUND", "Round not found");

const pastRounds = (deps: Deps, id: string, before: Date) => deps.prisma.$queryRaw<PastRound[]>`
  SELECT scheduled_at, verdict::text AS verdict FROM rounds
  WHERE monitor_id = ${id}::uuid AND scheduled_at < ${before}::timestamptz AND closed_at IS NOT NULL
  ORDER BY scheduled_at DESC LIMIT ${BEFORE_LIMIT}`;

/**
 * The incident that was open when the round closed, or is open now for an open round. No column joins the two, but the
 * evaluator closes a round and opens or resolves its incident in one transaction, and now() is one value in there:
 * rounds.closed_at equals incidents.opened_at or resolved_at to the microsecond. That names the round, unless the
 * commit closed several rounds of this monitor (after a backlog): placeIncidents then repeats the count.
 */
async function roundIncident(deps: Deps, userId: string, id: string, at: Date, round: RoundRow) {
  const closed = round.closed_exact;
  const rows = closed === null
    ? await deps.prisma.$queryRaw<IncidentRow[]>`
        SELECT id, status::text AS status, first_failure_at, opened_at, resolved_at, false AS opened_now, false AS resolved_now
        FROM incidents WHERE monitor_id = ${id}::uuid AND user_id = ${userId}::uuid AND status <> 'RESOLVED'`
    : await deps.prisma.$queryRaw<IncidentRow[]>`
        SELECT id, status::text AS status, first_failure_at, opened_at, resolved_at,
               opened_at = ${closed}::timestamptz AS opened_now, resolved_at IS NOT DISTINCT FROM ${closed}::timestamptz AS resolved_now
        FROM incidents
        WHERE monitor_id = ${id}::uuid AND user_id = ${userId}::uuid AND opened_at <= ${closed}::timestamptz
          AND (resolved_at IS NULL OR resolved_at >= ${closed}::timestamptz)
        ORDER BY opened_at, id`;
  if (!rows.some((i) => i.opened_now || i.resolved_now)) {
    return rows[0] ? { row: rows[0], openedHere: false, resolvedHere: false } : null;
  }

  const commit = await deps.prisma.$queryRaw<PastRound[]>`
    SELECT scheduled_at, verdict::text AS verdict FROM rounds
    WHERE monitor_id = ${id}::uuid AND scheduled_at >= ${new Date(at.getTime() - COMMIT_SPAN_MS)}::timestamptz
      AND scheduled_at <= ${new Date(at.getTime() + COMMIT_SPAN_MS)}::timestamptz AND closed_at = ${closed}::timestamptz
    ORDER BY scheduled_at`;
  let before = { down: 0, up: 0 };
  let thresholds: Thresholds = { failureThreshold: 1, recoveryThreshold: 1 }; // one round: it made every change
  if (commit.length > 1) {
    const [past, m] = await Promise.all([
      pastRounds(deps, id, commit[0]!.scheduled_at),
      deps.prisma.monitors.findUniqueOrThrow({ where: { id }, select: { failure_threshold: true, recovery_threshold: true } }),
    ]);
    before = countersAfter(past.map((r) => r.verdict));
    thresholds = { failureThreshold: m.failure_threshold, recoveryThreshold: m.recovery_threshold };
  }
  const places = placeIncidents(
    rows.map((i) => ({ id: i.id, openedNow: i.opened_now, resolvedNow: i.resolved_now })), commit.map((r) => r.verdict), before, thresholds);
  const here = commit.findIndex((r) => r.scheduled_at.getTime() === at.getTime());
  for (const row of rows) {
    const p = places.get(row.id)!;
    if ((p.opened ?? here) <= here && here <= (p.resolved ?? here)) {
      return { row, openedHere: p.opened === here, resolvedHere: p.resolved === here };
    }
  }
  return null;
}

/**
 * The alerts of these events. A delivered alert's outbox row goes after 7 days; its successful delivery stays for 90
 * and is read by its key (see queueAlerts in the evaluator). A skipped alert has no delivery, so after 7 days it is gone.
 */
async function roundAlerts(deps: Deps, userId: string, incident: IncidentRow, events: ("DOWN" | "RECOVERED")[]) {
  if (events.length === 0) return [];
  const rows = await deps.prisma.$queryRaw<AlertRow[]>`
    SELECT c.type::text AS channel_type, c.name AS channel_name, o.event_type::text AS event, o.status::text AS status, o.last_error,
           o.created_at AS queued_at, o.delivered_at, o.attempts::int AS attempts, c.id AS channel_id
    FROM outbox o JOIN notification_channels c ON c.id = o.channel_id
    WHERE o.incident_id = ${incident.id}::uuid AND o.user_id = ${userId}::uuid AND o.event_type::text = ANY(${events}::text[])
    UNION ALL
    SELECT c.type::text, c.name, e.event, 'DELIVERED', NULL,
           CASE e.event WHEN 'DOWN' THEN i.opened_at ELSE i.resolved_at END, d.at, d.attempt::int, c.id
    FROM incidents i
    JOIN notification_channels c ON c.user_id = i.user_id
    CROSS JOIN unnest(${events}::text[]) AS e(event)
    JOIN alert_deliveries d ON d.idempotency_key = 'inc:' || i.id || ':' || e.event || ':0:' || c.id AND d.delivered
    WHERE i.id = ${incident.id}::uuid AND i.user_id = ${userId}::uuid
      AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.idempotency_key = d.idempotency_key)
    ORDER BY queued_at, event, channel_name, channel_id`;
  return rows.map((a) => {
    const { status, skipReason, deliveredAt } = publicStatus(a);
    return {
      channelType: a.channel_type, channelName: a.channel_name, event: a.event, status, skipReason, queuedAt: a.queued_at,
      deliveredAt, attempts: a.attempts,
    };
  });
}

/** `at` has whole milliseconds, as in every answer; the stored time may be finer, so it is matched as a range. */
export async function getRound(deps: Deps, userId: string, id: string, at: Date) {
  await assertOwned(deps, userId, id);
  const end = new Date(at.getTime() + 1);
  const [round] = await deps.prisma.$queryRaw<RoundRow[]>`
    SELECT scheduled_at, dispatched_at, deadline_at, closed_at, close_reason::text AS close_reason, expected_regions, quorum::int AS quorum,
           verdict::text AS verdict, reporting::int AS reporting, failures::int AS failures, closed_at::text AS closed_exact
    FROM rounds
    WHERE monitor_id = ${id}::uuid AND scheduled_at >= ${at}::timestamptz AND scheduled_at < ${end}::timestamptz
    ORDER BY scheduled_at LIMIT 1`;
  if (!round) throw notFound();
  const [results, before, next, incident] = await Promise.all([
    deps.prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT region, source::text AS source, started_at, received_at, ok, status_code, error_class, error_detail, dns_ms, connect_ms,
             tls_ms, ttfb_ms, total_ms, host(resolved_ip) AS resolved_ip, tls_not_after, late, probe_unhealthy, is_anomaly, is_cold_start
      FROM check_results
      WHERE monitor_id = ${id}::uuid AND scheduled_at >= ${at}::timestamptz AND scheduled_at < ${end}::timestamptz
      ORDER BY region`,
    pastRounds(deps, id, at),
    deps.prisma.$queryRaw<{ scheduled_at: Date }[]>`
      SELECT scheduled_at FROM rounds
      WHERE monitor_id = ${id}::uuid AND scheduled_at >= ${end}::timestamptz AND closed_at IS NOT NULL
      ORDER BY scheduled_at LIMIT 1`,
    roundIncident(deps, userId, id, at, round),
  ]);
  const alerts = incident
    ? await roundAlerts(deps, userId, incident.row, [
      ...(incident.openedHere ? ["DOWN" as const] : []), ...(incident.resolvedHere ? ["RECOVERED" as const] : []),
    ])
    : [];
  return {
    round: {
      scheduledAt: round.scheduled_at, dispatchedAt: round.dispatched_at, deadlineAt: round.deadline_at,
      closedAt: round.closed_at, closeReason: round.close_reason, expectedRegions: round.expected_regions, quorum: round.quorum,
      verdict: round.verdict, reporting: round.reporting, failures: round.failures,
      results: results.map((r) => ({
        region: r.region, source: r.source, startedAt: r.started_at, receivedAt: r.received_at, ok: r.ok,
        statusCode: r.status_code, errorClass: r.error_class, errorDetail: r.error_detail, dnsMs: r.dns_ms,
        connectMs: r.connect_ms, tlsMs: r.tls_ms, ttfbMs: r.ttfb_ms, totalMs: r.total_ms, resolvedIp: r.resolved_ip,
        tlsNotAfter: r.tls_not_after, late: r.late, probeUnhealthy: r.probe_unhealthy, isAnomaly: r.is_anomaly,
        isColdStart: r.is_cold_start,
      })),
      before: before.map((r) => ({ scheduledAt: r.scheduled_at, verdict: r.verdict })),
      incident: incident && {
        id: incident.row.id, status: incident.row.status, firstFailureAt: incident.row.first_failure_at,
        openedAt: incident.row.opened_at, resolvedAt: incident.row.resolved_at,
        openedHere: incident.openedHere, resolvedHere: incident.resolvedHere,
      },
      alerts,
    },
    previousAt: before[0]?.scheduled_at ?? null,
    nextAt: next[0]?.scheduled_at ?? null,
  };
}
