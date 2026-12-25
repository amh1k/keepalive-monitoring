// "Sign out everywhere" for access tokens (D76): they aren't checked against the database, so a marker in Redis
// says that every token of this user signed up to that second is dead. Refresh tokens are revoked in Postgres.
import type { Deps } from "../app.js";
import { ACCESS_TTL_S } from "../auth/cookies.js";
import { sessionsRevokedKey } from "./rediskeys.js";

/**
 * Call it after the database commit: before it, a refresh could still sign a token newer than the marker.
 * Never throws: without Redis, an old access token lives on until it expires.
 */
export async function revokeSessions(deps: Deps, userId: string): Promise<void> {
  try {
    await deps.redis.set(sessionsRevokedKey(userId), String(Math.floor(Date.now() / 1000)), "EX", ACCESS_TTL_S);
  } catch (err) {
    deps.log.error("access tokens not revoked", { err: String(err) });
  }
}

/** Whether the token was signed at or before the user's last revocation. False when Redis can't say. */
export async function isRevoked(deps: Deps, c: { sub: string; iat: number }): Promise<boolean> {
  try {
    const marker = await deps.redis.get(sessionsRevokedKey(c.sub));
    return marker !== null && c.iat <= Number(marker);
  } catch {
    return false;
  }
}
