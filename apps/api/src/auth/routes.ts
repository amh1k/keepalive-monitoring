import { Router } from "express";
import type { RequestHandler } from "express";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { isRevoked } from "../lib/sessions.js";
import { z } from "zod";
import { confirmAccount, pendingWithPassword, resendFor } from "./confirm.js";
import { adoptGuest, applyMerge } from "./merge.js";
import { ACCESS_COOKIE, clearSessionCookies, REFRESH_COOKIE, setSessionCookies } from "./cookies.js";
import { forgetFailures, guardPassword, rememberBrowser } from "./loginlimit.js";
import { requireUser } from "./middleware.js";
import { addOAuthRoutes } from "./oauth/routes.js";
import { completeReset, requestReset } from "./reset.js";
import { credentialsSchema, forgotSchema, loginSchema, resetSchema, tokenSchema } from "./schemas.js";
import * as auth from "./service.js";

export type AuthLimiters = { auth: RequestHandler; guest: RequestHandler };

export function authRouter(deps: Deps, limit: AuthLimiters): Router {
  const r = Router();
  const refreshCookie = (c: Record<string, unknown> | undefined) =>
    typeof c?.[REFRESH_COOKIE] === "string" ? (c[REFRESH_COOKIE] as string) : undefined;

  /** The session the request carries, if any (no refresh, no 401): for sign-ups and sign-ins made as a guest. */
  const current = async (req: { cookies?: Record<string, unknown> }) => {
    const token = req.cookies?.[ACCESS_COOKIE];
    const claims = typeof token === "string" ? auth.verifyAccessToken(deps, token) : undefined;
    return claims && !(await isRevoked(deps, claims)) ? claims : undefined;
  };

  r.post("/register", limit.auth, async (req, res) => {
    const { email, password } = credentialsSchema.parse(req.body ?? {});
    const { userId, session } = await auth.register(deps, email, password, {
      guestId: await auth.guestFromCookies(deps, req.cookies), userAgent: req.get("user-agent"), ip: req.ip,
    });
    if (session) setSessionCookies(res, deps.config, session.accessToken, session.refreshToken);
    res.status(201).json({ user: await auth.me(deps, userId) });
  });

  r.post("/confirm-email", limit.auth, async (req, res) => {
    const { token } = tokenSchema.parse(req.body ?? {});
    const userId = await confirmAccount(deps, token);
    const guestId = await auth.guestFromCookies(deps, req.cookies);
    if (guestId && guestId !== userId) await adoptGuest(deps, guestId, userId);
    const s = await auth.startSession(deps, userId, false, req.get("user-agent"));
    setSessionCookies(res, deps.config, s.accessToken, s.refreshToken);
    res.status(200).json({ user: await auth.me(deps, userId) });
  });

  const resendSchema = z.object({ email: z.string().optional(), password: z.string().max(1024).optional() });
  r.post("/confirm-email/resend", limit.auth, async (req, res) => {
    const body = resendSchema.parse(req.body ?? {});
    let userId: string | undefined;
    if (body.email !== undefined || body.password !== undefined) {
      const { email, password } = loginSchema.parse(body);
      userId = await guardPassword(deps, req, res, email, "give back", async () => {
        const id = await pendingWithPassword(deps, email, password);
        if (!id) throw new HttpError(401, "INVALID_CREDENTIALS", "Email or password is incorrect");
        return id;
      });
    } else {
      userId = (await current(req))?.sub;
      if (!userId) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
    }
    await resendFor(deps, userId);
    res.status(202).json({ sent: true });
  });

  r.post("/login", limit.auth, async (req, res) => {
    const { email, password } = loginSchema.parse(req.body ?? {});
    const s = await guardPassword(deps, req, res, email, "clear", () =>
      auth.login(deps, email, password, req.get("user-agent")));
    const userId = auth.verifyAccessToken(deps, s.accessToken)!.sub;
    const guestId = await auth.guestFromCookies(deps, req.cookies);
    if (guestId) await adoptGuest(deps, guestId, userId);
    setSessionCookies(res, deps.config, s.accessToken, s.refreshToken);
    rememberBrowser(deps, req, res, email);
    res.status(200).json({ user: await auth.me(deps, userId) });
  });

  r.post("/forgot-password", limit.auth, (req, res) => {
    const { email } = forgotSchema.parse(req.body ?? {});
    // The same answer for every address, sent before any lookup (D77).
    res.status(202).json({ sent: true });
    void requestReset(deps, email).catch((err) =>
      (req.log ?? deps.log).error("reset request failed", { err: String(err) }));
  });

  r.post("/reset-password", limit.auth, async (req, res) => {
    const { token, password } = resetSchema.parse(req.body ?? {});
    const { access, email } = await completeReset(deps, token, password);
    await forgetFailures(deps, email, req.cookies, req.log ?? deps.log);
    rememberBrowser(deps, req, res, email);
    res.status(200).json(access);
  });

  r.post("/guest", limit.guest, async (req, res) => {
    const s = await auth.createGuest(deps, req.get("user-agent"), req.ip);
    setSessionCookies(res, deps.config, s.accessToken, s.refreshToken);
    res.status(201).json({ user: await auth.me(deps, auth.verifyAccessToken(deps, s.accessToken)!.sub) });
  });

  r.post("/upgrade", limit.auth, requireUser(deps), async (req, res) => {
    if (!req.user!.isGuest) throw new HttpError(403, "NOT_A_GUEST", "Only a guest account can be upgraded");
    const { email, password } = credentialsSchema.parse(req.body ?? {});
    await auth.upgrade(deps, req.user!.id, email, password);
    res.status(200).json({ user: await auth.me(deps, req.user!.id) });
  });

  const mergeSchema = z.object({ keep: z.array(z.uuid()).max(100) });
  r.post("/merge", limit.auth, requireUser(deps), async (req, res) => {
    if (req.user!.isGuest) throw new HttpError(403, "GUEST_NOT_ALLOWED", "Sign in to your account first");
    const { keep } = mergeSchema.parse(req.body ?? {});
    await applyMerge(deps, req.user!.id, keep);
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

  // Starting a link reads the access cookie itself (D70). A revoked one must not link a provider to the account.
  r.post("/oauth/:provider/start", async (req, _res, next) => {
    if (req.cookies?.[ACCESS_COOKIE] !== undefined && !(await current(req))) delete req.cookies[ACCESS_COOKIE];
    next();
  });
  addOAuthRoutes(r, deps, limit.auth);

  return r;
}
