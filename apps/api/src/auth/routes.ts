import { Router } from "express";
import type { RequestHandler } from "express";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { clearSessionCookies, REFRESH_COOKIE, setSessionCookies } from "./cookies.js";
import { requireUser } from "./middleware.js";
import { addOAuthRoutes } from "./oauth/routes.js";
import { credentialsSchema, loginSchema } from "./schemas.js";
import * as auth from "./service.js";

export type AuthLimiters = { auth: RequestHandler; guest: RequestHandler };

export function authRouter(deps: Deps, limit: AuthLimiters): Router {
  const r = Router();
  const refreshCookie = (c: Record<string, unknown> | undefined) =>
    typeof c?.[REFRESH_COOKIE] === "string" ? (c[REFRESH_COOKIE] as string) : undefined;

  r.post("/register", limit.auth, async (req, res) => {
    const { email, password } = credentialsSchema.parse(req.body ?? {});
    const s = await auth.register(deps, email, password, req.get("user-agent"));
    setSessionCookies(res, deps.config, s.accessToken, s.refreshToken);
    res.status(201).json({ user: await auth.me(deps, auth.verifyAccessToken(deps, s.accessToken)!.sub) });
  });

  r.post("/login", limit.auth, async (req, res) => {
    const { email, password } = loginSchema.parse(req.body ?? {});
    const s = await auth.login(deps, email, password, req.get("user-agent"));
    setSessionCookies(res, deps.config, s.accessToken, s.refreshToken);
    res.status(200).json({ user: await auth.me(deps, auth.verifyAccessToken(deps, s.accessToken)!.sub) });
  });

  r.post("/guest", limit.guest, async (req, res) => {
    const s = await auth.createGuest(deps, req.get("user-agent"), req.ip);
    setSessionCookies(res, deps.config, s.accessToken, s.refreshToken);
    res.status(201).json({ user: await auth.me(deps, auth.verifyAccessToken(deps, s.accessToken)!.sub) });
  });

  r.post("/upgrade", limit.auth, requireUser(deps), async (req, res) => {
    if (!req.user!.isGuest) throw new HttpError(403, "NOT_A_GUEST", "Only a guest account can be upgraded");
    const { email, password } = credentialsSchema.parse(req.body ?? {});
    const accessToken = await auth.upgrade(deps, req.user!.id, email, password);
    setSessionCookies(res, deps.config, accessToken);
    res.status(200).json({ user: await auth.me(deps, req.user!.id) });
  });

  r.post("/refresh", async (req, res) => {
    const s = await auth.refresh(deps, refreshCookie(req.cookies), req.get("user-agent"));
    setSessionCookies(res, deps.config, s.accessToken, s.refreshToken);
    res.status(204).end();
  });

  r.post("/logout", async (req, res) => {
    await auth.logout(deps, refreshCookie(req.cookies));
    clearSessionCookies(res, deps.config);
    res.status(204).end();
  });

  r.get("/me", requireUser(deps), async (req, res) => {
    res.json({ user: await auth.me(deps, req.user!.id) });
  });

  addOAuthRoutes(r, deps, limit.auth);

  return r;
}
