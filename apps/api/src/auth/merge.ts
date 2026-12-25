// A guest signing into an existing account (docs/superpowers/specs/2026-12-21-guest-to-account-design.md):
// the guest's own monitors move into the account with their history, then the guest goes. When they don't
// all fit under MEMBER_LIMIT, the choice waits in Redis (ka:merge:<memberId>, 24 h) and the guest is kept
// (its expiry pushed to 24 h) until the member picks, or until it expires like any guest.
import type { Deps } from "../app.js";
import { endDemo } from "../demo/service.js";
import { MonitorEvent_Op } from "../gen/keepalive/v1/events_pb.js";
import { HttpError } from "../lib/errors.js";
import { mergeKey } from "../lib/rediskeys.js";
import { publishMonitorEvent } from "../monitors/events.js";
import { MEMBER_LIMIT } from "../monitors/service.js";

export const MERGE_TTL_S = 24 * 3600;

export type PendingMerge = { room: number; monitors: { id: string; name: string; type: string; target: string | null }[] };

async function guestMonitors(deps: Deps, guestId: string) {
  return deps.prisma.$queryRaw<{ id: string; name: string; type: string; target: string | null }[]>`
    SELECT id, name, type::text AS type, target FROM monitors
    WHERE user_id = ${guestId}::uuid AND NOT is_demo AND deleted_at IS NULL ORDER BY created_at, id`;
}

async function memberCount(db: Pick<Deps["prisma"], "$queryRaw">, memberId: string): Promise<number> {
  const [r] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM monitors WHERE user_id = ${memberId}::uuid AND NOT is_demo AND deleted_at IS NULL`;
  return r!.n;
}

const isGuest = async (deps: Deps, id: string) =>
  (await deps.prisma.$queryRaw<{ x: number }[]>`SELECT 1 AS x FROM users WHERE id = ${id}::uuid AND is_guest`).length > 0;

/** Moves `keep` (in one transaction, under the member's row lock and limit), then deletes the guest. */
async function moveAndDiscard(deps: Deps, guestId: string, memberId: string, keep: string[]): Promise<void> {
  await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${memberId}::uuid FOR UPDATE`;
    const room = MEMBER_LIMIT - (await memberCount(tx, memberId));
    if (keep.length > room) {
      throw new HttpError(409, "MERGE_TOO_MANY", `Your account has room for ${Math.max(room, 0)} more monitors`);
    }
    if (keep.length) await tx.$queryRaw`SELECT move_guest_monitors(${guestId}::uuid, ${memberId}::uuid, ${keep}::uuid[])`;
  });
  await discardGuest(deps, guestId);
}

/** Ends the guest's demo, tells the scheduler its other monitors are gone, and deletes it. */
async function discardGuest(deps: Deps, guestId: string): Promise<void> {
  try {
    await endDemo(deps, guestId);
  } catch (err) {
    deps.log.error("demo set not ended", { err: String(err) });
  }
  const gone = await deps.prisma.$queryRaw<{ id: string }[]>`
    UPDATE monitors SET deleted_at = now() WHERE user_id = ${guestId}::uuid AND deleted_at IS NULL RETURNING id`;
  await deps.prisma.$executeRaw`DELETE FROM users WHERE id = ${guestId}::uuid AND is_guest`;
  for (const m of gone) await publishMonitorEvent(deps, m.id, MonitorEvent_Op.DELETED);
}

/**
 * Called after a sign-in into `memberId` from a browser holding guest `guestId`. "moved" when everything fit
 * (or there was nothing), "pending" when the member must choose.
 */
export async function adoptGuest(deps: Deps, guestId: string, memberId: string): Promise<"moved" | "pending" | "none"> {
  if (guestId === memberId || !(await isGuest(deps, guestId))) return "none";
  const mons = await guestMonitors(deps, guestId);
  const room = MEMBER_LIMIT - (await memberCount(deps.prisma, memberId));
  if (mons.length <= room) {
    try {
      await moveAndDiscard(deps, guestId, memberId, mons.map((m) => m.id));
      return "moved";
    } catch (e) {
      if (!(e instanceof HttpError && e.code === "MERGE_TOO_MANY")) throw e;
      // A monitor was added meanwhile: ask instead.
    }
  }
  await deps.prisma.$executeRaw`
    UPDATE users SET guest_expires_at = greatest(guest_expires_at, now() + interval '24 hours')
    WHERE id = ${guestId}::uuid AND is_guest`;
  try {
    await deps.redis.set(mergeKey(memberId), guestId, "EX", MERGE_TTL_S);
  } catch (err) {
    // The guest is untouched and expires as any guest would.
    deps.log.error("pending merge not stored", { err: String(err) });
  }
  return "pending";
}

/** The waiting choice for a member, or null. A record whose guest is gone is dropped. */
export async function pendingMerge(deps: Deps, memberId: string): Promise<PendingMerge | null> {
  let guestId: string | null;
  try {
    guestId = await deps.redis.get(mergeKey(memberId));
  } catch {
    return null;
  }
  if (!guestId) return null;
  if (!(await isGuest(deps, guestId))) {
    await deps.redis.del(mergeKey(memberId)).catch(() => undefined);
    return null;
  }
  const monitors = await guestMonitors(deps, guestId);
  return { room: Math.max(MEMBER_LIMIT - (await memberCount(deps.prisma, memberId)), 0), monitors };
}

/** The member's choice: `keep` move, the guest's other monitors are deleted with it. */
export async function applyMerge(deps: Deps, memberId: string, keep: string[]): Promise<void> {
  const guestId = await deps.redis.get(mergeKey(memberId));
  if (!guestId || !(await isGuest(deps, guestId))) {
    throw new HttpError(409, "NO_PENDING_MERGE", "There are no guest monitors waiting for a choice");
  }
  const mine = new Set((await guestMonitors(deps, guestId)).map((m) => m.id));
  const unknown = keep.map((id, i) => [id, i] as const).filter(([id]) => !mine.has(id));
  if (unknown.length) {
    throw new HttpError(400, "VALIDATION_FAILED", "Unknown monitor",
      unknown.map(([, i]) => ({ path: ["keep", i], message: "Not one of the guest's monitors" })));
  }
  await moveAndDiscard(deps, guestId, memberId, [...new Set(keep)]);
  await deps.redis.del(mergeKey(memberId)).catch(() => undefined);
}
