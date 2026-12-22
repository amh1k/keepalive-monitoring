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
  // Whole milliseconds: the stream carries ms, and both must compare equal. 24 days of ms fit int4.
  const rows = await deps.prisma.$queryRaw<{ monitor_id: string }[]>`
    UPDATE heartbeats h SET
      last_ping_at  = date_trunc('milliseconds', now()),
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

/** Stores a schedule and re-arms in one statement; does nothing when the values are the stored ones. */
export async function changeSchedule(
  tx: Prisma.TransactionClient, monitorId: string, s: { periodS?: number | undefined; graceS?: number | undefined },
): Promise<void> {
  const period = s.periodS ?? null;
  const grace = s.graceS ?? null;
  await tx.$executeRaw`
    UPDATE heartbeats SET
      period_s = coalesce(${period}::int, period_s), grace_s = coalesce(${grace}::int, grace_s),
      armed_at = now(), published_ping_at = last_ping_at, processed_ping_at = last_ping_at
    WHERE monitor_id = ${monitorId}::uuid
      AND (coalesce(${period}::int, period_s) IS DISTINCT FROM period_s OR coalesce(${grace}::int, grace_s) <> grace_s)`;
}
