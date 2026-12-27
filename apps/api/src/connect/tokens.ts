// Codes, grants and tokens of connected apps (docs/PRODUCT_SPEC.md 4.13). A grant is one Allow. Its access tokens open
// /mcp for an hour, its refresh token gets the next one. All are random and stored as SHA-256. Each kind has its own
// prefix, and only this file looks in these tables, so none of them can open anything else.
import { createHash } from "node:crypto";
import type { Deps } from "../app.js";
import type { TokenUser } from "../deploys/tokens.js";
import { randomToken, sha256 } from "../lib/tokens.js";
import { type Access, hostOf, type Limits, scopeOf, storedScopes } from "./access.js";
import { storedClientId } from "./registration.js";

const CODE_TTL_S = 60;
const ACCESS_TTL_S = 3600;
/** Counted from the last renewal: an app that isn't used for this long must ask again. */
const REFRESH_TTL_S = 30 * 24 * 3600;
/** Two windows of an app share one stored token and may renew at the same time. That is not theft. */
const LEEWAY_S = 30;
export const GRANT_LIMIT = 20;
/** Every renewal adds rows, so an app can't renew without end. */
const RENEWALS = 60;
const RENEWALS_WINDOW_S = 15 * 60;

const SECRET = "[A-Za-z0-9_-]{43}";
const CODE = new RegExp(`^kac_${SECRET}$`);
const ACCESS = new RegExp(`^kao_${SECRET}$`);
const REFRESH = new RegExp(`^kar_${SECRET}$`);
/** The words an app may make its PKCE verifier of (RFC 7636). */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

type Db = Pick<Deps["prisma"], "$queryRaw" | "$executeRaw">;

/** The app that asked, as it was shown. `clientId` is the stored form. `appHost`: where a registered app's answer goes. */
export type Asked = { clientId: string; clientName: string; appHost: string | null; redirectUri: string; challenge: string };

/** Makes the code that goes back to the app. Call it with the user's row locked. */
export async function createCode(db: Db, userId: string, a: Asked, limits: Limits): Promise<string> {
  const code = `kac_${randomToken()}`;
  await db.$executeRaw`
    INSERT INTO oauth_codes (code_hash, user_id, client_id, client_name, app_host, redirect_uri, code_challenge, scopes, access, monitor_ids, expires_at)
    VALUES (${sha256(code)}, ${userId}::uuid, ${a.clientId}, ${a.clientName}, ${a.appHost}, ${a.redirectUri}, ${a.challenge},
            ${storedScopes(limits)}, ${limits.access}, ${limits.monitorIds}::uuid[], now() + make_interval(secs => ${CODE_TTL_S}))`;
  return code;
}

export type TokenPair = { accessToken: string; refreshToken: string; expiresIn: number; scope: string };

async function newPair(db: Db, grantId: string, access: Access): Promise<TokenPair> {
  const accessToken = `kao_${randomToken()}`;
  const refreshToken = `kar_${randomToken()}`;
  await db.$executeRaw`
    INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES
      (${sha256(accessToken)}, ${grantId}::uuid, 'access', now() + make_interval(secs => ${ACCESS_TTL_S})),
      (${sha256(refreshToken)}, ${grantId}::uuid, 'refresh', now() + make_interval(secs => ${REFRESH_TTL_S}))`;
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_S, scope: scopeOf(access) };
}

const endGrant = (db: Db, id: string) =>
  db.$executeRaw`UPDATE oauth_grants SET revoked_at = now() WHERE id = ${id}::uuid AND revoked_at IS NULL`;

export const isVerifier = (s: string): boolean => VERIFIER.test(s);

export type CodeRequest = { code: string; clientId: string; verifier: string; redirectUri: string | undefined };
type CodeRow = { user_id: string; client_id: string; redirect_uri: string; code_challenge: string; grant_id: string | null };

/** Whether the request comes from the app that the code was made for: the same app, way back and PKCE secret. */
const madeFor = (c: CodeRow, r: CodeRequest): boolean =>
  c.client_id === storedClientId(r.clientId)
  && (r.redirectUri === undefined || c.redirect_uri === r.redirectUri)
  && createHash("sha256").update(r.verifier).digest("base64url") === c.code_challenge;

/**
 * Trades a code for a grant and its first tokens. The first try uses the code up, also when it fails. Undefined for
 * every refusal: the app isn't told more. Nothing throws in here, because that would undo what a refusal has written.
 */
export async function redeemCode(deps: Deps, r: CodeRequest): Promise<TokenPair | undefined> {
  if (!CODE.test(r.code)) return undefined;
  const hash = sha256(r.code);
  return deps.prisma.$transaction(async (tx) => {
    // The user's row first, as a password reset does: it ends open codes, so one of the two waits for the other.
    // The next statements read what was committed meanwhile (READ COMMITTED).
    await tx.$queryRaw`
      SELECT 1 AS x FROM users u JOIN oauth_codes c ON c.user_id = u.id WHERE c.code_hash = ${hash} FOR NO KEY UPDATE OF u`;
    const [code] = await tx.$queryRaw<CodeRow[]>`
      UPDATE oauth_codes SET used_at = now() WHERE code_hash = ${hash} AND used_at IS NULL AND expires_at > now()
      RETURNING user_id, client_id, redirect_uri, code_challenge, grant_id`;
    if (!code) {
      // Used before: two have the code, and one of them stole it. Only a request that is right in everything else
      // counts. Otherwise whoever sees an old code could disconnect the app (OAuth 2.1, section 7.5.3).
      const [used] = await tx.$queryRaw<CodeRow[]>`
        SELECT user_id, client_id, redirect_uri, code_challenge, grant_id
        FROM oauth_codes WHERE code_hash = ${hash} AND grant_id IS NOT NULL`;
      if (used && madeFor(used, r)) await endGrant(tx, used.grant_id!);
      return undefined;
    }
    if (!madeFor(code, r) || (await countGrants(tx, code.user_id)) >= GRANT_LIMIT) return undefined;
    // Copied from row to row: what the user allowed can't change on the way.
    const [grant] = await tx.$queryRaw<{ id: string; access: Access }[]>`
      INSERT INTO oauth_grants (user_id, client_id, client_name, app_host, scopes, access, monitor_ids, expires_at)
      SELECT user_id, client_id, client_name, app_host, scopes, access, monitor_ids, now() + make_interval(secs => ${REFRESH_TTL_S})
      FROM oauth_codes WHERE code_hash = ${hash}
      RETURNING id, access`;
    await tx.$executeRaw`UPDATE oauth_codes SET grant_id = ${grant!.id}::uuid WHERE code_hash = ${hash}`;
    return newPair(tx, grant!.id, grant!.access);
  });
}

/** Trades a refresh token for the next pair, with the access that the user allowed. "slow down" when the app renews without end. */
export async function renew(deps: Deps, token: string, clientId: string | undefined): Promise<TokenPair | "slow down" | undefined> {
  if (!REFRESH.test(token)) return undefined;
  const hash = sha256(token);
  return deps.prisma.$transaction(async (tx) => {
    // One renewal of a grant at a time, and none while it is being ended.
    await tx.$queryRaw`
      SELECT 1 AS x FROM oauth_grants g JOIN oauth_tokens t ON t.grant_id = g.id WHERE t.token_hash = ${hash} FOR UPDATE OF g`;
    const [t] = await tx.$queryRaw<{ grant_id: string; access: Access; client_id: string; stale: boolean; renewals: number }[]>`
      SELECT g.id AS grant_id, g.access, g.client_id,
             COALESCE(t.used_at <= now() - make_interval(secs => ${LEEWAY_S}), false) AS stale,
             (SELECT count(*)::int FROM oauth_tokens r WHERE r.grant_id = g.id AND r.kind = 'refresh'
                AND r.created_at > now() - make_interval(secs => ${RENEWALS_WINDOW_S})) AS renewals
      FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
      WHERE t.token_hash = ${hash} AND t.kind = 'refresh' AND t.expires_at > now() AND g.revoked_at IS NULL`;
    if (!t || (clientId !== undefined && storedClientId(clientId) !== t.client_id)) return undefined;
    if (t.stale) {
      // Replaced a while ago: somebody has a copy, and it can't be told who.
      await endGrant(tx, t.grant_id);
      return undefined;
    }
    if (t.renewals >= RENEWALS) return "slow down";
    await tx.$executeRaw`UPDATE oauth_tokens SET used_at = now() WHERE token_hash = ${hash} AND used_at IS NULL`;
    await tx.$executeRaw`
      UPDATE oauth_grants SET expires_at = now() + make_interval(secs => ${REFRESH_TTL_S}) WHERE id = ${t.grant_id}::uuid`;
    return newPair(tx, t.grant_id, t.access);
  });
}

/** The app signs out: either of its tokens ends the grant. False when nothing ended: unknown, over, or another app's. */
export async function giveBack(deps: Deps, token: string, clientId: string | undefined): Promise<boolean> {
  if (!ACCESS.test(token) && !REFRESH.test(token)) return false;
  const app = clientId === undefined ? null : storedClientId(clientId);
  const ended = await deps.prisma.$executeRaw`
    UPDATE oauth_grants g SET revoked_at = now() FROM oauth_tokens t
    WHERE t.token_hash = ${sha256(token)} AND g.id = t.grant_id AND g.revoked_at IS NULL
      AND (${app}::text IS NULL OR g.client_id = ${app})`;
  return ended > 0;
}

/** Whether it looks like one of our access tokens. An app holds an old one for as long as it hasn't renewed. */
export const isAccessToken = (token: string): boolean => ACCESS.test(token);

/** Whose access token this is, unless it is too old or its grant has ended. Notes the use at most once a minute. */
export async function findAccessToken(deps: Deps, token: string): Promise<TokenUser | undefined> {
  if (!isAccessToken(token)) return undefined;
  const [row] = await deps.prisma.$queryRaw<{
    id: string; user_id: string; access: Access; monitor_ids: string[] | null; client_id: string; client_name: string;
  }[]>`
    WITH found AS (
      SELECT g.id, g.user_id, g.access, g.monitor_ids::text[] AS monitor_ids, g.client_id, g.client_name
      FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
      WHERE t.token_hash = ${sha256(token)} AND t.kind = 'access' AND t.expires_at > now() AND g.revoked_at IS NULL
    ), used AS (
      UPDATE oauth_grants g SET last_used_at = now() FROM found
      WHERE g.id = found.id AND (g.last_used_at IS NULL OR g.last_used_at < now() - interval '1 minute')
    )
    SELECT id::text AS id, user_id::text AS user_id, access, monitor_ids, client_id, client_name FROM found`;
  return row && {
    id: row.user_id, tokenId: row.id,
    connection: {
      grantId: row.id, access: row.access, monitorIds: row.monitor_ids, appName: row.client_name, appHost: hostOf(row.client_id),
    },
  };
}

export async function countGrants(db: Db, userId: string): Promise<number> {
  const [r] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM oauth_grants WHERE user_id = ${userId}::uuid AND revoked_at IS NULL AND expires_at > now()`;
  return r!.n;
}

/**
 * Ends every connected app of a user, and the codes that could still make one. Call it with the user's row locked.
 * It leaves out what is over anyway: housekeeping may be deleting that, in another order, and the two could deadlock.
 */
export async function endAllGrants(db: Db, userId: string): Promise<void> {
  await db.$executeRaw`UPDATE oauth_grants SET revoked_at = now() WHERE user_id = ${userId}::uuid AND revoked_at IS NULL AND expires_at > now()`;
  await db.$executeRaw`UPDATE oauth_codes SET used_at = now() WHERE user_id = ${userId}::uuid AND used_at IS NULL AND expires_at > now()`;
}
