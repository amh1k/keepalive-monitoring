import type { CookieOptions, Response } from "express";
import type { Config } from "../config.js";

export const ACCESS_COOKIE = "ka_at";
export const REFRESH_COOKIE = "ka_rt";
/** A browser that signed in with a password before (auth/loginlimit.ts). Signing out keeps it. */
export const KNOWN_BROWSER_COOKIE = "ka_kb";
export const ACCESS_TTL_S = 15 * 60;
export const REFRESH_TTL_S = 30 * 24 * 3600;
export const KNOWN_BROWSER_TTL_S = 180 * 24 * 3600;

const base = (config: Config): CookieOptions => ({
  httpOnly: true,
  sameSite: "strict",
  secure: config.cookieSecure,
});

export function setSessionCookies(res: Response, config: Config, accessToken: string, refreshToken?: string): void {
  res.cookie(ACCESS_COOKIE, accessToken, { ...base(config), path: "/api", maxAge: ACCESS_TTL_S * 1000 });
  if (refreshToken !== undefined) {
    res.cookie(REFRESH_COOKIE, refreshToken, { ...base(config), path: "/api/v2/auth", maxAge: REFRESH_TTL_S * 1000 });
  }
}

export function setKnownBrowserCookie(res: Response, config: Config, value: string): void {
  res.cookie(KNOWN_BROWSER_COOKIE, value, { ...base(config), path: "/api/v2/auth", maxAge: KNOWN_BROWSER_TTL_S * 1000 });
}

export function clearSessionCookies(res: Response, config: Config): void {
  res.clearCookie(ACCESS_COOKIE, { ...base(config), path: "/api" });
  res.clearCookie(REFRESH_COOKIE, { ...base(config), path: "/api/v2/auth" });
}
