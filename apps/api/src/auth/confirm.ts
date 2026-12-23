// Email confirmation for password accounts (docs/superpowers/specs/2026-12-21-email-verification-design.md).
// A password sign-up or "Save my monitors" leaves a guest with a pending email and a password hash; the
// confirmation link turns it into a member. A pending email reserves nothing: the first valid click wins.
import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import type { Deps } from "../app.js";
import { publishOutboxNudge } from "../alerts/nudge.js";
import { withVerifySend } from "../channels/service.js";
import { endDemo } from "../demo/service.js";
import { accountMailPayload } from "../lib/accountmail.js";
import { isUniqueViolation } from "../lib/db.js";
import { HttpError } from "../lib/errors.js";
import { addressTag, signLink, verifyLink, VERIFY_LINK_TTL_S } from "../lib/links.js";
import { confirmSendsHourKey } from "../lib/rediskeys.js";
import { currentTraceparent } from "../lib/trace.js";

/** Confirmation mails one account may trigger per hour; each also takes one of VERIFY_SENDS_PER_DAY. */
export const CONFIRM_SENDS_PER_HOUR = 2;
export const BCRYPT_COST = 12;

type Tx = Parameters<Parameters<Deps["prisma"]["$transaction"]>[0]>[0];

export const emailTaken = () => new HttpError(409, "EMAIL_TAKEN", "An account with this email already exists");
const linkInvalid = () => new HttpError(400, "LINK_INVALID", "This link is not valid");
const linkExpired = () => new HttpError(410, "LINK_EXPIRED", "This link has expired");
const alreadyConfirmed = () =>
  new HttpError(409, "ALREADY_CONFIRMED", "This address is already confirmed. Sign in to continue.");
export const notConfirmed = () =>
  new HttpError(403, "EMAIL_NOT_CONFIRMED", "Confirm your email first: open the link we sent you");

/** A member already holds this address (confirmed or not). */
async function memberHolds(db: Pick<Tx, "$queryRaw">, email: string, exceptId?: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ x: number }[]>`
    SELECT 1 AS x FROM users WHERE lower(email) = ${email} AND (${exceptId ?? null}::uuid IS NULL OR id <> ${exceptId ?? null}::uuid)`;
  return rows.length > 0;
}

/** Takes one hourly send, then one daily send (shared with alert addresses), and runs `queue` under both. */
async function withConfirmSend<T>(deps: Deps, userId: string, queue: () => Promise<T>): Promise<T> {
  const key = confirmSendsHourKey(userId, new Date());
  let n: number;
  try {
    n = await deps.redis.incr(key);
    if (n === 1) await deps.redis.expire(key, 2 * 3600);
  } catch {
    throw new HttpError(503, "UNAVAILABLE", "Try again in a moment");
  }
  const giveBack = () => deps.redis.decr(key).catch(() => undefined);
  if (n > CONFIRM_SENDS_PER_HOUR) {
    await giveBack();
    throw new HttpError(429, "RESEND_LIMIT", "We just sent you a link. Check your inbox, or try again in an hour.");
  }
  try {
    return await withVerifySend(deps, userId, queue);
  } catch (e) {
    await giveBack();
    throw e;
  }
}

async function queueMail(deps: Deps, tx: Tx, userId: string, email: string): Promise<void> {
  const token = signLink(deps.config.linkSecret, "confirm-account", `${userId}:${addressTag(email)}`, VERIFY_LINK_TTL_S);
  const payload = accountMailPayload(deps.config.encKeys, email, {
    kind: "confirm_account", link: `${deps.config.webUrl}/confirm-account/${token}`,
  });
  await tx.outbox.create({
    data: {
      idempotency_key: `acct:${randomUUID()}`, user_id: userId, channel_id: null, event_type: "TEST",
      payload, traceparent: currentTraceparent() ?? null,
    },
  });
}

/** Gives a guest a pending email and password and mails the link. The guest stays a guest. */
export async function setPending(deps: Deps, guestId: string, email: string, password: string): Promise<void> {
  if (await memberHolds(deps.prisma, email)) throw emailTaken();
  const hash = await bcrypt.hash(password, BCRYPT_COST);
  await withConfirmSend(deps, guestId, () =>
    deps.prisma.$transaction(async (tx) => {
      const n = await tx.$executeRaw`
        UPDATE users SET pending_email = ${email}, password_hash = ${hash} WHERE id = ${guestId}::uuid AND is_guest`;
      if (n !== 1) throw new HttpError(403, "NOT_A_GUEST", "Only a guest account can be upgraded");
      await queueMail(deps, tx, guestId, email);
    }));
  await publishOutboxNudge(deps.redis, deps.log);
}

/** The address a user still has to confirm, or null. */
async function toConfirm(deps: Deps, userId: string): Promise<string | null> {
  const u = (await deps.prisma.$queryRaw<{ email: string | null; pending_email: string | null; verified: boolean; is_guest: boolean }[]>`
    SELECT email, pending_email, email_verified_at IS NOT NULL AS verified, is_guest FROM users WHERE id = ${userId}::uuid`)[0];
  if (!u) return null;
  if (u.pending_email && (u.is_guest || u.email == null)) return u.pending_email;
  if (!u.is_guest && u.email && !u.verified) return u.email;
  return null;
}

/** Sends the link again for a signed-in user (guest with a pending email, or an unconfirmed member). */
export async function resendFor(deps: Deps, userId: string): Promise<void> {
  const email = await toConfirm(deps, userId);
  if (!email) throw new HttpError(409, "NOTHING_TO_CONFIRM", "This account has no email waiting to be confirmed");
  await withConfirmSend(deps, userId, () => deps.prisma.$transaction((tx) => queueMail(deps, tx, userId, email)));
  await publishOutboxNudge(deps.redis, deps.log);
}

/** Accounts waiting on this address whose password matches (newest first). */
export async function pendingWithPassword(deps: Deps, email: string, password: string): Promise<string | null> {
  const rows = await deps.prisma.$queryRaw<{ id: string; password_hash: string | null }[]>`
    SELECT id, password_hash FROM users
    WHERE lower(pending_email) = ${email} AND (is_guest OR email IS NULL) AND password_hash IS NOT NULL
    ORDER BY created_at DESC LIMIT 5`;
  for (const r of rows) if (r.password_hash && (await bcrypt.compare(password, r.password_hash))) return r.id;
  return null;
}

/**
 * The click that confirms the address. Returns the member's id, for its session. A guest becomes a member with
 * the address; an existing member whose address was never confirmed gets it confirmed. Another account holding
 * the address by now wins. On a confirmed address the link does nothing: it must not sign in after a reset.
 */
export async function confirmAccount(deps: Deps, token: string): Promise<string> {
  const check = verifyLink(deps.config.linkSecret, "confirm-account", token);
  if (!check.ok) throw check.reason === "expired" ? linkExpired() : linkInvalid();
  const [userId, tag] = check.subject.split(":");
  if (!userId || !tag || !/^[0-9a-f-]{36}$/.test(userId)) throw linkInvalid();

  let converted = false;
  try {
    await deps.prisma.$transaction(async (tx) => {
      const u = (await tx.$queryRaw<{ email: string | null; pending_email: string | null; is_guest: boolean; verified: boolean }[]>`
        SELECT email, pending_email, is_guest, email_verified_at IS NOT NULL AS verified FROM users WHERE id = ${userId}::uuid FOR UPDATE`)[0];
      if (!u) throw linkInvalid();
      if (u.is_guest) {
        const email = u.pending_email;
        if (!email || addressTag(email) !== tag) throw linkInvalid();
        if (await memberHolds(tx, email)) throw emailTaken();
        await tx.$executeRaw`
          UPDATE users SET email = pending_email, pending_email = NULL, email_verified_at = now(),
            is_guest = false, guest_expires_at = NULL
          WHERE id = ${userId}::uuid`;
        // The first click wins: other guests waiting on this address lose it.
        await tx.$executeRaw`
          UPDATE users SET pending_email = NULL WHERE is_guest AND lower(pending_email) = lower(${email})`;
        converted = true;
        return;
      }
      if (u.email && addressTag(u.email) === tag) {
        if (u.verified) throw alreadyConfirmed();
        await tx.$executeRaw`UPDATE users SET email_verified_at = now() WHERE id = ${userId}::uuid`;
        return;
      }
      if (u.email == null && u.pending_email && addressTag(u.pending_email) === tag) throw emailTaken();
      throw linkInvalid();
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw emailTaken();
    throw e;
  }
  if (converted) {
    // Members have no demo (D55). A failure is only logged.
    try {
      await endDemo(deps, userId);
    } catch (err) {
      deps.log.error("demo set not ended", { err: String(err) });
    }
  }
  return userId;
}
