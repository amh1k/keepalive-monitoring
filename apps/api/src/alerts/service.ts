import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import type { OutboxRow } from "../notifier/types.js";
import { publishOutboxNudge } from "./nudge.js";

export type AlertView = {
  id: string; channelId: string; event: OutboxRow["eventType"]; status: "PENDING" | "SENDING" | "DELIVERED" | "FAILED";
  attempts: number; lastError: string | null; createdAt: string; deliveredAt: string | null;
};

const notFound = () => new HttpError(404, "NOT_FOUND", "Alert not found");

export async function getAlert(deps: Deps, userId: string, id: string): Promise<AlertView> {
  const r = await deps.prisma.outbox.findFirst({
    where: { id, user_id: userId, channel_id: { not: null } }, // account mail isn't an alert
    select: {
      id: true, channel_id: true, event_type: true, status: true, attempts: true, last_error: true,
      created_at: true, delivered_at: true,
    },
  });
  if (!r) throw notFound();
  return {
    id: r.id, channelId: r.channel_id!, event: r.event_type as AlertView["event"], status: r.status,
    attempts: r.attempts, lastError: r.last_error, createdAt: r.created_at.toISOString(),
    deliveredAt: r.delivered_at?.toISOString() ?? null,
  };
}

/** D52: FAILED → PENDING with attempts 0, due now. Anything else is 409 NOT_FAILED. */
export async function retryAlert(deps: Deps, userId: string, id: string): Promise<AlertView> {
  const count = await deps.prisma.$executeRaw`
    UPDATE outbox SET status = 'PENDING', attempts = 0, next_attempt_at = now(), last_error = NULL
    WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND channel_id IS NOT NULL AND status = 'FAILED'`;
  if (count !== 1) {
    await getAlert(deps, userId, id); // 404 when it isn't mine
    throw new HttpError(409, "NOT_FAILED", "Only a failed alert can be retried");
  }
  await publishOutboxNudge(deps.redis, deps.log);
  return getAlert(deps, userId, id);
}
