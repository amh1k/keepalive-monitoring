import type { RequestHandler, Response, Router } from "express";
import { z } from "zod";
import type { Deps } from "../../app.js";
import { HttpError } from "../../lib/errors.js";
import { ACCESS_COOKIE, setSessionCookies } from "../cookies.js";
import { requireUser } from "../middleware.js";
import { guestFromCookies, verifyAccessToken } from "../service.js";
import { finishFlow, OAUTH_COOKIE, OAUTH_COOKIE_PATH, OAUTH_TTL_S, safeReturnTo, startFlow } from "./flow.js";
import { listSignInMethods, unlink } from "./identities.js";
import { clientFor, OAuthError, type Provider, PROVIDERS } from "./providers.js";

const startSchema = z.object({ returnTo: z.string().optional(), link: z.boolean().optional() });

/** Adds the provider sign-in routes (D69, D70) to the auth router. */
export function addOAuthRoutes(r: Router, deps: Deps, limit: RequestHandler): void {
  const cookieOpts = { httpOnly: true, sameSite: "lax" as const, secure: deps.config.cookieSecure, path: OAUTH_COOKIE_PATH };
  const enabled = () => PROVIDERS.filter((p) => clientFor(deps, p) != null);
  const provider = (raw: unknown): Provider => {
    const p = PROVIDERS.find((x) => x === raw);
    if (!p || !clientFor(deps, p)) throw new HttpError(404, "PROVIDER_DISABLED", "This sign-in method isn't available");
    return p;
  };
  const membersOnly: RequestHandler = (req, _res, next) => {
    if (req.user!.isGuest) throw new HttpError(403, "GUEST_NOT_ALLOWED", "Save your account first");
    next();
  };

  r.get("/providers", (_req, res) => {
    res.json({ providers: enabled() });
  });

  r.post("/oauth/:provider/start", limit, async (req, res) => {
    const p = provider(req.params.provider);
    const body = startSchema.parse(req.body ?? {});
    const returnTo = body.returnTo === undefined ? "/app" : safeReturnTo(body.returnTo);
    if (!returnTo) throw new HttpError(400, "VALIDATION_FAILED", "returnTo must be a path under /app");
    // Decided here, never in the callback, which can't see the Strict session cookies (D70).
    // A guest's browser carries its guest along, link or not (guest-to-account design).
    const guestId = (await guestFromCookies(deps, req.cookies)) ?? null;
    let link: { sub: string; iat: number } | null = null;
    if (body.link && !guestId) {
      const token: unknown = req.cookies?.[ACCESS_COOKIE];
      const claims = typeof token === "string" ? verifyAccessToken(deps, token) : undefined;
      if (!claims) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
      link = { sub: claims.sub, iat: claims.iat };
    }
    const { url, bindToken } = await startFlow(deps, p, link, returnTo, guestId);
    res.cookie(OAUTH_COOKIE, bindToken, { ...cookieOpts, maxAge: OAUTH_TTL_S * 1000 });
    res.json({ url });
  });

  r.get("/oauth/:provider/callback", async (req, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.clearCookie(OAUTH_COOKIE, cookieOpts);
    const p = PROVIDERS.find((x) => x === req.params.provider && clientFor(deps, x)) ?? null;
    const q = (k: string) => (typeof req.query[k] === "string" ? (req.query[k] as string) : undefined);
    const fail = (code: string, base = "/login") =>
      res.redirect(302, `${deps.config.webUrl}${base}?oauth_error=${code}${p ? `&provider=${p}` : ""}`);
    if (!p) return fail("OAUTH_FAILED");
    const bind: unknown = req.cookies?.[OAUTH_COOKIE];
    try {
      const { session, redirect } = await finishFlow(
        deps, p, { state: q("state"), code: q("code"), error: q("error") },
        typeof bind === "string" ? bind : undefined, req.get("user-agent"),
      );
      setSessionCookies(res, deps.config, session.accessToken, session.refreshToken);
      res.redirect(302, redirect);
    } catch (e) {
      if (e instanceof OAuthError) {
        (req.log ?? deps.log).warn("provider sign-in refused", { provider: p, code: e.code, reason: e.message });
        return fail(e.code, e.base);
      }
      (req.log ?? deps.log).error("provider sign-in failed", { provider: p, err: String(e) });
      fail("OAUTH_FAILED");
    }
  });

  r.get("/identities", requireUser(deps), membersOnly, async (req, res) => {
    res.json(await listSignInMethods(deps, req.user!.id));
  });

  r.delete("/identities/:provider", requireUser(deps), membersOnly, async (req, res) => {
    const p = PROVIDERS.find((x) => x === req.params.provider);
    if (!p) throw new HttpError(404, "NOT_LINKED", "This sign-in method isn't linked");
    await unlink(deps, req.user!.id, p);
    res.status(204).end();
  });
}
