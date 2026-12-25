import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import type { Deps } from "../../../src/app.js";
import {
  accountKey, forgetFailures, guardPassword, KNOWN_BROWSER_TTL_S, knownBrowserId, signKnownBrowser, waitText,
} from "../../../src/auth/loginlimit.js";
import { HttpError } from "../../../src/lib/errors.js";

const SECRET = "s".repeat(40);
const EMAIL = "ada@example.com";
const wrong = () => new HttpError(401, "INVALID_CREDENTIALS", "no");

describe("the account key", () => {
  it("ignores case and spaces, and needs the secret", () => {
    const key = accountKey(SECRET, EMAIL);
    expect(accountKey(SECRET, "  ADA@Example.com ")).toBe(key);
    expect(accountKey(SECRET, "bob@example.com")).not.toBe(key);
    expect(accountKey("t".repeat(40), EMAIL)).not.toBe(key);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the known-browser cookie", () => {
  const ada = accountKey(SECRET, EMAIL);
  const bob = accountKey(SECRET, "bob@example.com");
  const now = new Date("2026-12-23T12:00:00Z");
  const cookie = signKnownBrowser(SECRET, ada, undefined, now);
  const id = knownBrowserId(SECRET, ada, cookie, now)!;

  it("is good for its own account until it expires", () => {
    expect(id).toBeTruthy();
    const at = (s: number) => new Date(now.getTime() + s * 1000);
    expect(knownBrowserId(SECRET, ada, cookie, at(KNOWN_BROWSER_TTL_S - 1))).toBe(id);
    expect(knownBrowserId(SECRET, ada, cookie, at(KNOWN_BROWSER_TTL_S))).toBeUndefined();
    expect(knownBrowserId(SECRET, bob, cookie, now)).toBeUndefined();
    expect(knownBrowserId("t".repeat(40), ada, cookie, now)).toBeUndefined();
  });

  it("does not name the account", () => {
    expect(cookie).not.toContain(ada);
    expect(cookie).not.toContain("ada");
  });

  it("keeps a given id and makes a new one otherwise", () => {
    expect(knownBrowserId(SECRET, ada, signKnownBrowser(SECRET, ada, id, now), now)).toBe(id);
    expect(knownBrowserId(SECRET, ada, signKnownBrowser(SECRET, ada, undefined, now), now)).not.toBe(id);
  });

  it("refuses anything changed or malformed", () => {
    const [i, e, m] = cookie.split(".") as [string, string, string];
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    const bad = [
      `${flip(i)}.${e}.${m}`, `${i}.${Number(e) + 1}.${m}`, `${i}.${e}.${flip(m)}`, `${i}.${e}`, `${cookie}.x`, `${cookie}=`,
      "", "..", undefined, null, 5, { id: i },
    ];
    for (const v of bad) expect(knownBrowserId(SECRET, ada, v, now), String(v)).toBeUndefined();
  });
});

it("the wait text rounds up to whole minutes", () => {
  expect(waitText(1)).toBe("1 minute");
  expect(waitText(60)).toBe("1 minute");
  expect(waitText(61)).toBe("2 minutes");
  expect(waitText(900)).toBe("15 minutes");
});

/** guardPassword with a Redis that keeps the slots in memory. The real script runs in the integration tests. */
function setup() {
  const slots = new Map<string, Set<string>>();
  const redis = {
    eval: vi.fn(async (_script: string, _n: number, key: string, slot: string, max: number) => {
      const s = slots.get(key) ?? new Set();
      if (s.size >= max) return 700_500;
      slots.set(key, s.add(slot));
      return 0;
    }),
    srem: vi.fn(async (key: string, slot: string) => Number(slots.get(key)?.delete(slot) ?? false)),
    del: vi.fn(async (...keys: string[]) => keys.filter((k) => slots.delete(k)).length),
  };
  const warn = vi.fn();
  const deps = { config: { jwtSecret: SECRET }, redis, log: { info() {}, warn, error() {} } } as unknown as Deps;
  const setHeader = vi.fn();
  const attempt = <T>(check: () => Promise<T>, right: "clear" | "give back" = "clear", cookie?: string) =>
    guardPassword(deps, { cookies: { ka_kb: cookie } } as unknown as Request, { setHeader } as unknown as Response, EMAIL, right, check);
  const fail = async (cookie?: string) =>
    ((await attempt(async () => { throw wrong(); }, "clear", cookie).catch((e: unknown) => e)) as HttpError).code;
  const count = () => slots.get(shared)?.size ?? 0;
  const shared = `ka:rl:login:${accountKey(SECRET, EMAIL)}`;
  return { deps, redis, slots, warn, setHeader, attempt, fail, count, shared };
}

describe("guardPassword", () => {
  it("refuses the eleventh attempt without checking it", async () => {
    const t = setup();
    for (let i = 0; i < 10; i++) expect(await t.fail()).toBe("INVALID_CREDENTIALS");
    const check = vi.fn(async () => "in");
    await expect(t.attempt(check)).rejects.toMatchObject({
      status: 429, code: "ACCOUNT_LIMITED",
      message: "Too many failed sign-ins for this address. Try again in 12 minutes, or reset your password.",
    });
    expect(check).not.toHaveBeenCalled();
    expect(t.setHeader).toHaveBeenCalledWith("Retry-After", "701");
  });

  it("a right password clears the count, or only gives its slot back", async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) await t.fail();
    expect(await t.attempt(async () => "ok", "give back")).toBe("ok");
    expect(t.count()).toBe(3);
    await t.attempt(async () => "ok");
    expect(t.count()).toBe(0);
  });

  it("only a wrong password is a failure", async () => {
    const t = setup();
    await t.fail();
    for (const e of [new Error("database down"), new HttpError(403, "EMAIL_NOT_CONFIRMED", "confirm first")]) {
      await expect(t.attempt(async () => { throw e; })).rejects.toBe(e);
      expect(t.count()).toBe(1);
    }
  });

  it("a known browser has its own count, and its sign-in leaves the shared one", async () => {
    const t = setup();
    const cookie = signKnownBrowser(SECRET, accountKey(SECRET, EMAIL));
    for (let i = 0; i < 10; i++) await t.fail();
    expect(await t.fail()).toBe("ACCOUNT_LIMITED");
    expect(await t.attempt(async () => "in", "clear", cookie)).toBe("in");
    expect(t.count()).toBe(10);
    for (let i = 0; i < 10; i++) expect(await t.fail(cookie)).toBe("INVALID_CREDENTIALS");
    expect(await t.fail(cookie)).toBe("ACCOUNT_LIMITED");
  });

  it("lets the attempt through with one warning when Redis fails", async () => {
    const t = setup();
    for (const f of Object.values(t.redis)) (f as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("Command timed out"));
    expect(await t.attempt(async () => "in")).toBe("in");
    expect(t.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.warn.mock.calls)).not.toMatch(/ada|example\.com/);
    expect(t.redis.del).not.toHaveBeenCalled();
    await expect(forgetFailures(t.deps, EMAIL, {}, t.deps.log)).resolves.toBeUndefined();
  });

  it("a failed clean-up doesn't change the answer", async () => {
    const t = setup();
    t.redis.del.mockRejectedValue(new Error("down"));
    t.redis.srem.mockRejectedValue(new Error("down"));
    expect(await t.attempt(async () => "in")).toBe("in");
    const e = new Error("database down");
    await expect(t.attempt(async () => { throw e; })).rejects.toBe(e);
  });
});
