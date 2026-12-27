import type { Prisma } from "../../generated/prisma/client.js";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { randomToken, sha256 } from "../lib/tokens.js";
import { publishHeartbeatNudge } from "./events.js";

export type PingKind = "ok" | "start" | "fail";

/** 128 random bits. Only the hash is stored; the prefix lets a user recognise the URL in a crontab. */
export function newPingToken(): { token: string; hash: Buffer<ArrayBuffer>; prefix: string } {
  const token = randomToken(16);
  return { token, hash: sha256(token), prefix: token.slice(0, 6) };
}

/** Cron jobs call this address, so it needs the API's public origin. */
export function pingBase(deps: Deps): string {
  if (!deps.config.apiUrl) {
    throw new HttpError(503, "PINGS_NOT_CONFIGURED", "Cron job monitors aren't available on this server yet");
  }
  return `${deps.config.apiUrl}/hb/`;
}

/** Stores a ping, also while the monitor is paused, and returns its monitor's id; null for an unknown token. */
export async function recordPing(deps: Deps, token: string, kind: PingKind): Promise<string | null> {
  const hash = sha256(token);
  if (kind === "start") {
    // No nudge: nothing is published for a start.
    const rows = await deps.prisma.$queryRaw<{ monitor_id: string }[]>`
      UPDATE heartbeats h SET last_start_at = now() FROM monitors m
      WHERE h.token_hash = ${hash} AND m.id = h.monitor_id AND m.deleted_at IS NULL
      RETURNING h.monitor_id`;
    return rows[0]?.monitor_id ?? null;
  }
  // Whole milliseconds: the stream carries ms, and both must compare equal. Each ping is later than the one
  // before: two with the same time would share a round, and the second would be dropped as a duplicate.
  // A failure the evaluator hasn't confirmed is kept beside the ping that replaces it. 24 days of ms fit int4.
  const rows = await deps.prisma.$queryRaw<{ monitor_id: string }[]>`
    UPDATE heartbeats h SET
      failed_ping_at = CASE WHEN NOT h.last_ping_ok AND h.last_ping_at > coalesce(h.processed_ping_at, '-infinity')
                            THEN h.last_ping_at ELSE h.failed_ping_at END,
      failed_run_ms  = CASE WHEN NOT h.last_ping_ok AND h.last_ping_at > coalesce(h.processed_ping_at, '-infinity')
                            THEN h.last_run_ms ELSE h.failed_run_ms END,
      last_ping_at  = greatest(date_trunc('milliseconds', now()), h.last_ping_at + INTERVAL '1 millisecond'),
      last_ping_ok  = ${kind === "ok"}::boolean,
      last_run_ms   = CASE WHEN h.last_start_at > now() - INTERVAL '24 days'
                           THEN (extract(epoch FROM now() - h.last_start_at) * 1000)::int END,
      last_start_at = NULL
    FROM monitors m
    WHERE h.token_hash = ${hash} AND m.id = h.monitor_id AND m.deleted_at IS NULL
    RETURNING h.monitor_id`;
  const id = rows[0]?.monitor_id;
  if (!id) return null;
  await publishHeartbeatNudge(deps, id);
  return id;
}

/** Replaces the ping URL. The old one stops at once. */
export async function rotatePingToken(deps: Deps, userId: string, monitorId: string): Promise<{ pingUrl: string }> {
  const notFound = () => new HttpError(404, "NOT_FOUND", "Monitor not found");
  const m = await deps.prisma.monitors.findFirst({
    where: { id: monitorId, user_id: userId, deleted_at: null }, select: { type: true },
  });
  if (!m) throw notFound();
  if (m.type !== "HEARTBEAT") throw new HttpError(409, "NOT_HEARTBEAT", "Only cron job monitors have a ping URL");
  const base = pingBase(deps);
  const { token, hash, prefix } = newPingToken();
  const count = await deps.prisma.$executeRaw`
    UPDATE heartbeats h SET token_hash = ${hash}, token_prefix = ${prefix} FROM monitors m
    WHERE h.monitor_id = ${monitorId}::uuid AND m.id = h.monitor_id
      AND m.user_id = ${userId}::uuid AND m.deleted_at IS NULL`;
  if (count !== 1) throw notFound();
  return { pingUrl: base + token };
}

/**
 * Counts the next run from now. The last ping is marked as handled, or the scheduler would publish one that
 * came while the monitor was paused.
 */
export async function rearm(tx: Prisma.TransactionClient, monitorId: string): Promise<void> {
  await tx.$executeRaw`
    UPDATE heartbeats SET armed_at = now(), published_ping_at = last_ping_at, processed_ping_at = last_ping_at
    WHERE monitor_id = ${monitorId}::uuid`;
}

type ScheduleChange = {
  periodS?: number | undefined; cronExpr?: string | undefined; timezone?: string | undefined; graceS?: number | undefined;
};

/**
 * Stores a schedule and re-arms in one statement; does nothing when the values are the stored ones. A period
 * replaces an expression and the other way round. The scheduler's answer to the old schedule is cleared, so
 * the next one it writes belongs to this schedule. `marks`: the new set_by_app, for a change by a connected app.
 */
export async function changeSchedule(
  tx: Prisma.TransactionClient, monitorId: string, s: ScheduleChange, marks?: Record<string, string>,
): Promise<void> {
  const period = s.periodS ?? null;
  const expr = s.cronExpr ?? null;
  const zone = s.timezone ?? null;
  const grace = s.graceS ?? null;
  const setByApp = marks ? JSON.stringify(marks) : null;
  await tx.$executeRaw`
    UPDATE heartbeats h SET
      period_s = n.period_s, cron_expr = n.cron_expr, timezone = n.timezone, grace_s = n.grace_s,
      set_by_app = coalesce(${setByApp}::jsonb, h.set_by_app),
      next_due_at = NULL, schedule_error = NULL,
      armed_at = now(), published_ping_at = h.last_ping_at, processed_ping_at = h.last_ping_at
    FROM (
      SELECT monitor_id,
             CASE WHEN ${expr}::text IS NULL THEN coalesce(${period}::int, period_s) END AS period_s,
             CASE WHEN ${period}::int IS NULL THEN coalesce(${expr}::text, cron_expr) END AS cron_expr,
             CASE WHEN ${period}::int IS NULL THEN coalesce(${zone}::text, timezone) ELSE 'UTC' END AS timezone,
             coalesce(${grace}::int, grace_s) AS grace_s
      FROM heartbeats WHERE monitor_id = ${monitorId}::uuid
    ) n
    WHERE h.monitor_id = n.monitor_id
      AND (h.period_s, h.cron_expr, h.timezone, h.grace_s) IS DISTINCT FROM (n.period_s, n.cron_expr, n.timezone, n.grace_s)`;
}
