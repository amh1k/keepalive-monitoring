// Failed sign-ins per account: 10 in 15 minutes, then every attempt waits for the window to end. A browser that
// signed in before has its own count, so someone else's guesses don't lock the owner out.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import type { Logger } from "../lib/log.js";
import { loginFailuresKey } from "../lib/rediskeys.js";
import { randomToken } from "../lib/tokens.js";
import { KNOWN_BROWSER_COOKIE, KNOWN_BROWSER_TTL_S, setKnownBrowserCookie } from "./cookies.js";

export { KNOWN_BROWSER_TTL_S };
export const MAX_FAILURES = 10;
export const WINDOW_MS = 15 * 60_000;

const hmac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text).digest();

/** Stands for the address in Redis and in the cookie's signature. */
export const accountKey = (secret: string, email: string) =>
  hmac(hmac(secret, "login-limit:account"), email.trim().toLowerCase()).toString("hex");

const signature = (secret: string, account: string, id: string, expires: string) =>
  hmac(hmac(secret, "login-limit:known-browser"), `${id}.${expires}.${account}`).toString("base64url");

/** The cookie's value: id.expiry.signature. The account is only inside the signature. */
export function signKnownBrowser(secret: string, account: string, id = randomToken(16), now = new Date()): string {
  const expires = String(Math.floor(now.getTime() / 1000) + KNOWN_BROWSER_TTL_S);
  return `${id}.${expires}.${signature(secret, account, id, expires)}`;
}

/** The browser's id, if the cookie was signed for this account and hasn't expired. */
export function knownBrowserId(secret: string, account: string, cookie: unknown, now = new Date()): string | undefined {
  const m = typeof cookie === "string" ? /^([\w-]{22})\.(\d{1,12})\.([\w-]{43})$/.exec(cookie) : null;
  if (!m) return undefined;
  const [, id, expires, sig] = m as unknown as [string, string, string, string];
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(signature(secret, account, id, expires)))) return undefined;
  return Math.floor(now.getTime() / 1000) < Number(expires) ? id : undefined;
}

export function waitText(seconds: number): string {
  const min = Math.ceil(seconds / 60);
  return `${min} minute${min === 1 ? "" : "s"}`;
}

/**
 * Takes a slot: 0, or the milliseconds left when all are taken. A set of attempts rather than a number, so giving
 * a slot back after the count was cleared or has expired changes nothing.
 */
const TAKE = `
if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[2]) then
  local left = redis.call('PTTL', KEYS[1])
  if left >= 0 then return math.max(left, 1) end
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  return tonumber(ARGV[3])
end
redis.call('SADD', KEYS[1], ARGV[1])
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[3]) end
return 0`;

const browserOf = (deps: Deps, account: string, cookies: Request["cookies"]) =>
  knownBrowserId(deps.config.jwtSecret, account, cookies?.[KNOWN_BROWSER_COOKIE]);

const warnUnavailable = (log: Logger, err: unknown) => log.warn("sign-in limit unavailable", { err: String(err) });

/**
 * Runs a password check under the account's limit. INVALID_CREDENTIALS keeps the slot; any other error gives it
 * back. `right` says what a right password does: only a real sign-in clears the count. An unconfirmed sign-up
 * proves nothing about the address, so it just gives its slot back. Without Redis the check runs unlimited.
 */
export async function guardPassword<T>(
  deps: Deps, req: Request, res: Response, email: string, right: "clear" | "give back", check: () => Promise<T>,
): Promise<T> {
  const log = req.log ?? deps.log;
  const account = accountKey(deps.config.jwtSecret, email);
  const key = loginFailuresKey(account, browserOf(deps, account, req.cookies));
  const slot = randomUUID();
  let left = 0;
  let taken = false;
  try {
    left = Number(await deps.redis.eval(TAKE, 1, key, slot, MAX_FAILURES, WINDOW_MS));
    taken = true;
  } catch (err) {
    warnUnavailable(log, err);
  }
  if (left > 0) {
    const seconds = Math.ceil(left / 1000);
    res.setHeader("Retry-After", String(seconds));
    throw new HttpError(429, "ACCOUNT_LIMITED",
      `Too many failed sign-ins for this address. Try again in ${waitText(seconds)}, or reset your password.`);
  }
  const undo = async (how: "clear" | "give back") => {
    if (!taken) return;
    try {
      await (how === "clear" ? deps.redis.del(key) : deps.redis.srem(key, slot));
    } catch (err) {
      warnUnavailable(log, err);
    }
  };
  let value: T;
  try {
    value = await check();
  } catch (err) {
    if (!(err instanceof HttpError && err.code === "INVALID_CREDENTIALS")) await undo("give back");
    throw err;
  }
  await undo(right);
  return value;
}

/** After a password reset: the shared count and this browser's own start again. */
export async function forgetFailures(deps: Deps, email: string, cookies: Request["cookies"], log: Logger): Promise<void> {
  const account = accountKey(deps.config.jwtSecret, email);
  const id = browserOf(deps, account, cookies);
  try {
    await deps.redis.del(loginFailuresKey(account), ...(id ? [loginFailuresKey(account, id)] : []));
  } catch (err) {
    warnUnavailable(log, err);
  }
}

/** Marks this browser as known for the account, for another 180 days. A known one keeps its id, and so its count. */
export function rememberBrowser(deps: Deps, req: Request, res: Response, email: string): void {
  const account = accountKey(deps.config.jwtSecret, email);
  setKnownBrowserCookie(res, deps.config,
    signKnownBrowser(deps.config.jwtSecret, account, browserOf(deps, account, req.cookies)));
}
