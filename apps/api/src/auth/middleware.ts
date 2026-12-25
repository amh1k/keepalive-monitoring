import type { RequestHandler } from "express";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { isRevoked } from "../lib/sessions.js";
import { ACCESS_COOKIE } from "./cookies.js";
import { verifyAccessToken } from "./service.js";

/**
 * Sets req.user from the access-token cookie, or answers 401.
 * For guests with less than 23 h left, it also pushes guest_expires_at to now() + 24 h.
 */
export function requireUser(deps: Deps): RequestHandler {
  return async (req, _res, next) => {
    const token: unknown = req.cookies?.[ACCESS_COOKIE];
    const claims = typeof token === "string" ? verifyAccessToken(deps, token) : undefined;
    if (!claims || (await isRevoked(deps, claims))) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
    if (claims.guest) {
      await deps.prisma.$executeRaw`
        UPDATE users SET guest_expires_at = now() + interval '24 hours'
        WHERE id = ${claims.sub}::uuid AND is_guest AND guest_expires_at < now() + interval '23 hours'`;
    }
    req.user = { id: claims.sub, isGuest: claims.guest, iat: claims.iat };
    next();
  };
}
