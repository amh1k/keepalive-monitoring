import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import type { Deps } from "../app.js";
import { isUniqueViolation } from "../lib/db.js";
import { createDemoForGuest, endDemo } from "../demo/service.js";
import { HttpError } from "../lib/errors.js";
import { randomToken, sha256 } from "../lib/tokens.js";
import { ACCESS_TTL_S, REFRESH_TTL_S } from "./cookies.js";

const BCRYPT_COST = 12;
/** Refresh-token reuse within this window counts as two tabs racing (D16). */
const RACE_WINDOW_S = 10;
const GUEST_TTL = "24 hours";

export type Session = { accessToken: string; refreshToken: string };
export type AccessClaims = { sub: string; guest: boolean };

let dummyHash: Promise<string> | undefined;
/** Compared against when the email is unknown, so timing doesn't reveal accounts. */
const getDummyHash = () => (dummyHash ??= bcrypt.hash("not-a-real-password", BCRYPT_COST));

export function signAccessToken(deps: Deps, userId: string, isGuest: boolean): string {
  return jwt.sign({ guest: isGuest } satisfies Omit<AccessClaims, "sub">, deps.config.jwtSecret, {
    algorithm: "HS256",
    subject: userId,
    expiresIn: ACCESS_TTL_S,
  });
}

export function verifyAccessToken(deps: Deps, token: string): AccessClaims | undefined {
  try {
    const p = jwt.verify(token, deps.config.jwtSecret, { algorithms: ["HS256"] });
    if (typeof p !== "object" || typeof p.sub !== "string") return undefined;
    return { sub: p.sub, guest: p.guest === true };
  } catch {
    return undefined;
  }
}

type Db = Pick<Deps["prisma"], "refresh_tokens">;

async function newRefreshToken(db: Db, userId: string, familyId: string, userAgent?: string): Promise<string> {
  const token = randomToken();
  await db.refresh_tokens.create({
    data: {
      user_id: userId,
      family_id: familyId,
      token_hash: sha256(token),
      user_agent: userAgent?.slice(0, 512) || null,
      expires_at: new Date(Date.now() + REFRESH_TTL_S * 1000),
    },
  });
  return token;
}

export async function startSession(deps: Deps, userId: string, isGuest: boolean, userAgent?: string): Promise<Session> {
  const refreshToken = await newRefreshToken(deps.prisma, userId, randomUUID(), userAgent);
  return { accessToken: signAccessToken(deps, userId, isGuest), refreshToken };
}

const emailTaken = () => new HttpError(409, "EMAIL_TAKEN", "An account with this email already exists");

export async function register(deps: Deps, email: string, password: string, userAgent?: string): Promise<Session> {
  const hash = await bcrypt.hash(password, BCRYPT_COST);
  let id: string;
  try {
    ({ id } = await deps.prisma.users.create({ data: { email, password_hash: hash }, select: { id: true } }));
  } catch (e) {
    if (isUniqueViolation(e)) throw emailTaken();
    throw e;
  }
  return startSession(deps, id, false, userAgent);
}

export async function login(deps: Deps, email: string, password: string, userAgent?: string): Promise<Session> {
  // Exact match on the stored (lowercased) email; lower(email) lets the unique index serve it.
  const rows = await deps.prisma.$queryRaw<{ id: string; password_hash: string | null }[]>`
    SELECT id, password_hash FROM users WHERE lower(email) = ${email} AND NOT is_guest`;
  const user = rows[0];
  const ok = await bcrypt.compare(password, user?.password_hash ?? (await getDummyHash()));
  if (!user || !user.password_hash || !ok) {
    throw new HttpError(401, "INVALID_CREDENTIALS", "Email or password is incorrect");
  }
  return startSession(deps, user.id, false, userAgent);
}

export async function createGuest(deps: Deps, userAgent?: string, ip?: string): Promise<Session> {
  const rows = await deps.prisma.$queryRaw<{ id: string }[]>`
    INSERT INTO users (is_guest, guest_expires_at) VALUES (true, now() + ${GUEST_TTL}::interval) RETURNING id`;
  // The populated dashboard (D55). Without it the guest still works, so a failure is only logged.
  try {
    await createDemoForGuest(deps, rows[0]!.id, ip);
  } catch (err) {
    deps.log.error("demo set not created", { err: String(err) });
  }
  return startSession(deps, rows[0]!.id, true, userAgent);
}

/** Turns a guest into a member in one UPDATE; the id (and the guest's monitors) stay. */
export async function upgrade(deps: Deps, userId: string, email: string, password: string): Promise<string> {
  const hash = await bcrypt.hash(password, BCRYPT_COST);
  let count: number;
  try {
    count = await deps.prisma.$executeRaw`
      UPDATE users SET email = ${email}, password_hash = ${hash}, is_guest = false, guest_expires_at = NULL
      WHERE id = ${userId}::uuid AND is_guest`;
  } catch (e) {
    if (isUniqueViolation(e)) throw emailTaken();
    throw e;
  }
  if (count !== 1) throw new HttpError(403, "NOT_A_GUEST", "Only a guest account can be upgraded");
  // Members have no demo (D55): the demo set goes, the user's own monitors stay.
  try {
    await endDemo(deps, userId);
  } catch (err) {
    deps.log.error("demo set not ended", { err: String(err) });
  }
  return signAccessToken(deps, userId, false);
}

const tokenInvalid = () => new HttpError(401, "TOKEN_INVALID", "The session is invalid or has expired");

/** Rotates a refresh token. See M2 plan Task 8, "Refresh, step by step". */
export async function refresh(deps: Deps, token: string | undefined, userAgent?: string): Promise<Session> {
  if (!token) throw tokenInvalid();
  const hash = sha256(token);
  const rotated = await deps.prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ user_id: string; family_id: string; is_guest: boolean }[]>`
      UPDATE refresh_tokens rt SET used_at = now()
      FROM users u
      WHERE rt.token_hash = ${hash} AND rt.used_at IS NULL AND rt.revoked_at IS NULL AND rt.expires_at > now()
        AND u.id = rt.user_id
      RETURNING rt.user_id, rt.family_id, u.is_guest`;
    const row = rows[0];
    if (!row) return undefined;
    const refreshToken = await newRefreshToken(tx, row.user_id, row.family_id, userAgent);
    return { accessToken: signAccessToken(deps, row.user_id, row.is_guest), refreshToken };
  });
  if (rotated) return rotated;

  const rows = await deps.prisma.$queryRaw<{ family_id: string; usable: boolean; used: boolean; recent: boolean }[]>`
    SELECT family_id,
           revoked_at IS NULL AND expires_at > now() AS usable,
           used_at IS NOT NULL AS used,
           COALESCE(used_at > now() - make_interval(secs => ${RACE_WINDOW_S}), false) AS recent
    FROM refresh_tokens WHERE token_hash = ${hash}`;
  const t = rows[0];
  if (!t || !t.usable || !t.used) throw tokenInvalid();
  if (t.recent) {
    // Two tabs refreshing at once (D16): the other request already rotated it. Revoke nothing.
    throw new HttpError(401, "REFRESH_RACE", "The session was just refreshed by another request");
  }
  await revokeFamily(deps, t.family_id);
  throw new HttpError(401, "TOKEN_REUSED", "The session was used twice and has been ended");
}

async function revokeFamily(deps: Deps, familyId: string): Promise<void> {
  await deps.prisma.$executeRaw`
    UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = ${familyId}::uuid AND revoked_at IS NULL`;
}

export async function logout(deps: Deps, token: string | undefined): Promise<void> {
  if (!token) return;
  await deps.prisma.$executeRaw`
    UPDATE refresh_tokens SET revoked_at = now()
    WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = ${sha256(token)})
      AND revoked_at IS NULL`;
}

export async function me(deps: Deps, userId: string) {
  const u = await deps.prisma.users.findUnique({
    where: { id: userId },
    select: { id: true, email: true, is_guest: true, guest_expires_at: true, password_hash: true },
  });
  if (!u) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
  return {
    id: u.id, email: u.email, isGuest: u.is_guest, guestExpiresAt: u.guest_expires_at, hasPassword: u.password_hash != null,
  };
}
