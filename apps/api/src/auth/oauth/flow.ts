import { createHash, timingSafeEqual } from "node:crypto";
import type { Deps } from "../../app.js";
import { endDemo } from "../../demo/service.js";
import { isUniqueViolation } from "../../lib/db.js";
import { oauthKey } from "../../lib/rediskeys.js";
import { isRevoked } from "../../lib/sessions.js";
import { randomToken, sha256 } from "../../lib/tokens.js";
import { adoptGuest } from "../merge.js";
import { type Session, startSession } from "../service.js";
import { authorizeUrl, exchange, OAuthError, type Provider, type ProviderIdentity } from "./providers.js";

export const OAUTH_COOKIE = "ka_oauth";
export const OAUTH_COOKIE_PATH = "/api/v2/auth/oauth";
export const OAUTH_TTL_S = 600;

const SETTINGS = "/app/settings";
const KEEP_MONITORS = "/app/keep-monitors";

type Pending = {
  provider: Provider;
  verifier: string;
  nonce: string;
  bindHash: string;
  returnTo: string;
  /** A member linking a provider from Settings. */
  linkUserId: string | null;
  /** When that member's access token was signed: a password reset meanwhile ends the flow (D76). */
  linkIat?: number;
  /** The guest this browser held at the start: it becomes the account, or its monitors move into it. */
  guestId?: string | null;
};

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomToken(32);
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** "/app" or a path under it, nothing that a browser could read as another host. */
export function safeReturnTo(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 2000) return null;
  if (!/^\/app(?:[/?#]|$)/.test(v)) return null;
  if (v.includes("//") || v.includes("\\") || /[\u0000-\u001f\u007f]/.test(v)) return null;
  return v;
}

export async function startFlow(
  deps: Deps, p: Provider, link: { sub: string; iat: number } | null, returnTo: string, guestId: string | null = null,
): Promise<{ url: string; bindToken: string }> {
  const state = randomToken(32);
  const bindToken = randomToken(32);
  const nonce = randomToken(16);
  const { verifier, challenge } = pkcePair();
  const pending: Pending = {
    provider: p, verifier, nonce, bindHash: sha256(bindToken).toString("hex"), returnTo, guestId,
    linkUserId: link?.sub ?? null, linkIat: link?.iat,
  };
  await deps.redis.set(oauthKey(state), JSON.stringify(pending), "EX", OAUTH_TTL_S);
  return { url: authorizeUrl(deps, p, { state, challenge, nonce }), bindToken };
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** The provider's redirect back: checks state and browser, trades the code, finds or makes the account. */
export async function finishFlow(
  deps: Deps,
  p: Provider,
  q: { state?: string; code?: string; error?: string },
  bindToken: string | undefined,
  userAgent?: string,
): Promise<{ session: Session; redirect: string }> {
  // Single use: the state is gone after this read, whatever happens next.
  const raw = q.state ? await deps.redis.getdel(oauthKey(q.state)) : null;
  let pending: Pending | null = null;
  try {
    pending = raw ? (JSON.parse(raw) as Pending) : null;
  } catch {
    pending = null;
  }
  const bound = pending != null && pending.provider === p && bindToken != null && sameHash(sha256(bindToken).toString("hex"), pending.bindHash);
  const base = bound && pending!.linkUserId ? SETTINGS : "/login";
  if (q.error) throw new OAuthError("CANCELLED", base);
  if (!bound || !pending) throw new OAuthError("STATE_INVALID");
  if (!q.code) throw new OAuthError("OAUTH_FAILED", base);

  let ident: ProviderIdentity;
  try {
    ident = await exchange(deps, p, q.code, pending.verifier, pending.nonce);
  } catch (e) {
    if (e instanceof OAuthError) throw new OAuthError(e.code, base, e.message);
    throw e;
  }

  // Checked last, just before linking: a stolen session must not gain a sign-in that survives the reset.
  if (pending.linkUserId && (await isRevoked(deps, { sub: pending.linkUserId, iat: pending.linkIat ?? 0 }))) {
    throw new OAuthError("STATE_INVALID");
  }

  const guestId = pending.guestId ?? null;
  const r = await resolveAccount(deps, p, ident, pending.linkUserId, guestId).catch((e: unknown) => {
    if (e instanceof OAuthError) throw new OAuthError(e.code, base, e.message);
    if (isUniqueViolation(e)) throw new OAuthError(pending!.linkUserId ? "IDENTITY_IN_USE" : "ACCOUNT_EXISTS", base);
    throw e;
  });
  if (r.convertedGuest) {
    // Members have no demo (D55), as with the password upgrade. A failure is only logged.
    try {
      await endDemo(deps, r.userId);
    } catch (err) {
      deps.log.error("demo set not ended", { err: String(err) });
    }
  }
  // Signing into an account that already exists: the guest's monitors come along (or wait for a choice).
  const merge = guestId && guestId !== r.userId ? await adoptGuest(deps, guestId, r.userId) : "none";
  const session = await startSession(deps, r.userId, false, userAgent);
  const path = r.linkedMember ? `${SETTINGS}?linked=${p}` : merge === "pending" ? KEEP_MONITORS : pending.returnTo;
  return { session, redirect: `${deps.config.webUrl}${path}` };
}

type Resolved = { userId: string; convertedGuest: boolean; linkedMember: boolean };

/** Spec 4.10's rules, in one transaction. Emails never merge accounts. */
async function resolveAccount(
  deps: Deps, p: Provider, ident: ProviderIdentity, linkUserId: string | null, guestId: string | null,
): Promise<Resolved> {
  return deps.prisma.$transaction(async (tx) => {
    /**
     * Whether another account holds the provider's (verified) email. A password account that never confirmed
     * it doesn't (email verification design): it is detached, keeping the address as pending_email.
     */
    const emailOwner = async (exceptId: string | null) => {
      const o = (
        await tx.$queryRaw<{ id: string; verified: boolean }[]>`
          SELECT id, email_verified_at IS NOT NULL AS verified FROM users WHERE lower(email) = ${ident.email}
            AND (${exceptId}::uuid IS NULL OR id <> ${exceptId}::uuid) LIMIT 1 FOR UPDATE`
      )[0];
      if (o && !o.verified) {
        await tx.$executeRaw`UPDATE users SET pending_email = email, email = NULL WHERE id = ${o.id}::uuid`;
        return undefined;
      }
      return o;
    };
    // Guests waiting on this address by password lose it: the provider proved who owns it.
    const releasePending = () =>
      tx.$executeRaw`UPDATE users SET pending_email = NULL WHERE is_guest AND lower(pending_email) = ${ident.email}`;

    const known = (
      await tx.$queryRaw<{ user_id: string }[]>`
        SELECT user_id FROM user_identities WHERE provider = ${p} AND provider_subject = ${ident.subject}`
    )[0];

    if (known) {
      if (linkUserId && linkUserId !== known.user_id) throw new OAuthError("IDENTITY_IN_USE");
      // A guest signing into this account: finishFlow moves its monitors (guest-to-account design).
      await tx.$executeRaw`
        UPDATE user_identities SET last_used_at = now() WHERE provider = ${p} AND provider_subject = ${ident.subject}`;
      return { userId: known.user_id, convertedGuest: false, linkedMember: linkUserId != null };
    }

    if (linkUserId) {
      const u = (
        await tx.$queryRaw<{ is_guest: boolean }[]>`SELECT is_guest FROM users WHERE id = ${linkUserId}::uuid FOR UPDATE`
      )[0];
      if (!u) throw new OAuthError("STATE_INVALID");
      if (!u.is_guest) {
        const has = await tx.$queryRaw<{ x: number }[]>`
          SELECT 1 AS x FROM user_identities WHERE user_id = ${linkUserId}::uuid AND provider = ${p}`;
        if (has.length) throw new OAuthError("PROVIDER_ALREADY_LINKED");
        await tx.$executeRaw`
          INSERT INTO user_identities (provider, provider_subject, user_id, email)
          VALUES (${p}, ${ident.subject}, ${linkUserId}::uuid, ${ident.email})`;
        return { userId: linkUserId, convertedGuest: false, linkedMember: true };
      }
    }

    if (guestId) {
      // A guest with a new identity ("Save my monitors" or "Continue with"): the guest becomes the member.
      const g = (await tx.$queryRaw<{ x: number }[]>`SELECT 1 AS x FROM users WHERE id = ${guestId}::uuid AND is_guest FOR UPDATE`)[0];
      if (g) {
        if (await emailOwner(guestId)) throw new OAuthError("ACCOUNT_EXISTS");
        await releasePending();
        await tx.$executeRaw`
          UPDATE users SET email = ${ident.email}, email_verified_at = now(), is_guest = false, guest_expires_at = NULL,
            pending_email = NULL, updated_at = now()
          WHERE id = ${guestId}::uuid AND is_guest`;
        await tx.$executeRaw`
          INSERT INTO user_identities (provider, provider_subject, user_id, email)
          VALUES (${p}, ${ident.subject}, ${guestId}::uuid, ${ident.email})`;
        return { userId: guestId, convertedGuest: true, linkedMember: false };
      }
    }

    if (await emailOwner(null)) throw new OAuthError("ACCOUNT_EXISTS");
    await releasePending();
    const created = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO users (email, email_verified_at) VALUES (${ident.email}, now()) RETURNING id`;
    const userId = created[0]!.id;
    await tx.$executeRaw`
      INSERT INTO user_identities (provider, provider_subject, user_id, email, last_used_at)
      VALUES (${p}, ${ident.subject}, ${userId}::uuid, ${ident.email}, now())`;
    return { userId, convertedGuest: false, linkedMember: false };
  });
}
