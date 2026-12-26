// API tokens (D93): "ka_" and 32 random bytes. Only the SHA-256 is stored. A token has one scope and opens one thing:
// the deploy webhook, or the MCP endpoint, which only reads.
import type { Request, RequestHandler } from "express";
import type { Deps } from "../app.js";
import type { Connection } from "../connect/access.js";
import { HttpError } from "../lib/errors.js";
import { randomToken, sha256 } from "../lib/tokens.js";

export const TOKEN_LIMIT = 5;
export const SCOPES = ["deploys:write", "read"] as const;
export type Scope = (typeof SCOPES)[number];
/** What the list shows of a token: "ka_" and four characters. */
const PREFIX_LENGTH = 7;

const TOKEN = /^ka_[A-Za-z0-9_-]{43}$/;

/** The token of `Authorization: Bearer <token>`, of whatever kind. */
export const bearerToken = (req: Pick<Request, "get">): string | undefined =>
  /^bearer +(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];

/** What the limit per token counts by: the token's hash, so no Redis key holds a token. */
export const tokenLimitKey = (req: Pick<Request, "get">): string => sha256(bearerToken(req) ?? "").toString("hex");

/** `connection`: what the user allowed on the Allow page. null for a token made by hand, which can never change anything. */
export type TokenUser = { id: string; tokenId: string; connection: Connection | null };

/**
 * The owner of an API token, unless it is revoked or lacks the scope. Notes the use at most once a minute.
 * What can't be an API token costs no query.
 */
export async function findApiToken(deps: Deps, token: string, scope: Scope): Promise<TokenUser | undefined> {
  if (!TOKEN.test(token)) return undefined;
  const [row] = await deps.prisma.$queryRaw<{ id: string; user_id: string }[]>`
    WITH t AS (
      SELECT id, user_id FROM api_tokens
      WHERE token_hash = ${sha256(token)} AND revoked_at IS NULL AND ${scope}::text = ANY(scopes)
    ), used AS (
      UPDATE api_tokens a SET last_used_at = now() FROM t
      WHERE a.id = t.id AND (a.last_used_at IS NULL OR a.last_used_at < now() - interval '1 minute')
    )
    SELECT id::text AS id, user_id::text AS user_id FROM t`;
  return row && { id: row.user_id, tokenId: row.id, connection: null };
}

export const tokenInvalid = () => new HttpError(401, "TOKEN_INVALID", "The API token is missing, wrong or revoked");

/**
 * Sets req.tokenUser from the Authorization header, and reads no cookie. `find` says whose the token is. Malformed,
 * unknown and revoked tokens all count on `limitUnknown` and get the same answer, with `challenge`.
 */
export function requireToken(
  find: (token: string) => Promise<TokenUser | undefined>, limitUnknown: RequestHandler, challenge = "Bearer",
): RequestHandler {
  return async (req, res, next) => {
    const token = bearerToken(req);
    const user = token === undefined ? undefined : await find(token);
    if (user) {
      req.tokenUser = user;
      next();
      return;
    }
    await limitUnknown(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      res.setHeader("WWW-Authenticate", challenge);
      next(tokenInvalid());
    });
  };
}

export type TokenView = { id: string; name: string; tokenPrefix: string; scopes: string[]; createdAt: Date; lastUsedAt: Date | null };

const COLUMNS = { id: true, name: true, token_prefix: true, scopes: true, created_at: true, last_used_at: true } as const;

const view = (
  r: { id: string; name: string; token_prefix: string; scopes: string[]; created_at: Date; last_used_at: Date | null },
): TokenView => ({
  id: r.id, name: r.name, tokenPrefix: r.token_prefix, scopes: r.scopes, createdAt: r.created_at, lastUsedAt: r.last_used_at,
});

/** The user's tokens that still work. */
export async function listTokens(deps: Deps, userId: string): Promise<TokenView[]> {
  const rows = await deps.prisma.api_tokens.findMany({
    where: { user_id: userId, revoked_at: null }, select: COLUMNS, orderBy: [{ created_at: "asc" }, { id: "asc" }],
  });
  return rows.map(view);
}

/** The secret is in this answer only. The row decides who is a guest, not the access token. */
export async function createToken(
  deps: Deps, userId: string, name: string, scope: Scope,
): Promise<{ token: TokenView; secret: string }> {
  if (scope === "read" && !deps.config.mcp) {
    throw new HttpError(403, "SCOPE_NOT_AVAILABLE", "Tokens for AI assistants are not available");
  }
  const secret = `ka_${randomToken()}`;
  const row = await deps.prisma.$transaction(async (tx) => {
    // Serialises creates per user, so parallel requests can't overshoot the limit.
    const [user] = await tx.$queryRaw<{ is_guest: boolean }[]>`
      SELECT is_guest FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
    if (user.is_guest) throw new HttpError(403, "GUEST_NOT_ALLOWED", "Create an account to make an API token");
    if ((await tx.api_tokens.count({ where: { user_id: userId, revoked_at: null } })) >= TOKEN_LIMIT) {
      throw new HttpError(409, "TOKEN_LIMIT", `An account can have at most ${TOKEN_LIMIT} API tokens`);
    }
    return tx.api_tokens.create({
      data: {
        user_id: userId, name, token_prefix: secret.slice(0, PREFIX_LENGTH), token_hash: sha256(secret), scopes: [scope],
      },
      select: COLUMNS,
    });
  });
  return { token: view(row), secret };
}

export async function revokeToken(deps: Deps, userId: string, id: string): Promise<void> {
  const count = await deps.prisma.$executeRaw`
    UPDATE api_tokens SET revoked_at = now() WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND revoked_at IS NULL`;
  if (count !== 1) throw new HttpError(404, "NOT_FOUND", "API token not found");
}
