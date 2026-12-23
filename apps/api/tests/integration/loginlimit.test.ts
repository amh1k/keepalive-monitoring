import type request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { accountKey, MAX_FAILURES, WINDOW_MS } from "../../src/auth/loginlimit.js";
import { requestReset } from "../../src/auth/reset.js";
import { openAccountMail } from "../../src/lib/accountmail.js";
import { loginFailuresKey } from "../../src/lib/rediskeys.js";
import {
  client, CLOSED_PORT, closeOwnerDb, cookieValue, linkToken, makeApp, ownerDb, signUp, type TestApp, uniqueEmail,
} from "./helpers.js";
import { describeDb, env } from "./setup.js";

const PASSWORD = "correct horse battery"; // signUp's
const WRONG = "wrong password!";

// client() has a new address each time, so the limit per address (20) stays out of the way.
describeDb("sign-in limit per account", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const send = (path: string, email: string, password: string, kb?: string, app = t.app) => {
    const r = client(app).post(`/api/v2/auth/${path}`);
    if (kb) r.set("Cookie", `ka_kb=${encodeURIComponent(kb)}`);
    return r.send({ email, password });
  };
  const login = (email: string, password = WRONG, kb?: string, app = t.app) => send("login", email, password, kb, app);
  const resend = (email: string, password = WRONG) => send("confirm-email/resend", email, password);
  const code = (r: request.Response) => r.body.error?.code as string | undefined;
  const failures = async (email: string, n: number, kb?: string) => {
    for (let i = 0; i < n; i++) expect(code(await login(email, WRONG, kb)), String(i)).toBe("INVALID_CREDENTIALS");
  };
  const keyOf = (email: string) => loginFailuresKey(accountKey(t.deps.config.jwtSecret, email));
  const count = (email: string) => t.deps.redis.scard(keyOf(email));
  /** Fills the shared count, as ten failures would, without their ten bcrypt runs. */
  const fill = async (email: string, n = MAX_FAILURES, ms = WINDOW_MS) => {
    await t.deps.redis.sadd(keyOf(email), ...Array.from({ length: n }, (_, i) => `seed-${i}`));
    await t.deps.redis.pexpire(keyOf(email), ms);
  };
  async function member() {
    const email = uniqueEmail("limit");
    return { ...(await signUp(t.app, "limit", email)), email };
  }
  /** Signs in and returns the known-browser cookie. */
  const known = async (email: string, kb?: string) => {
    const r = await login(email, PASSWORD, kb);
    expect(r.status).toBe(200);
    return cookieValue(r, "ka_kb")!;
  };
  async function resetToken(u: { id: string; email: string }) {
    await requestReset(t.deps, u.email);
    const { rows } = await ownerDb().query(
      `SELECT payload FROM outbox WHERE user_id = $1 AND payload->>'kind' = 'reset_password' ORDER BY created_at DESC LIMIT 1`, [u.id]);
    return linkToken(openAccountMail(t.deps.config.encKeys, rows[0].payload)!.link!);
  }

  it("ten failures, then 429 for any password, the same for an unknown address", async () => {
    const u = await member();
    const nobody = uniqueEmail("nobody");
    const answers = [];
    for (const email of [u.email, nobody]) {
      await failures(email, 10);
      await t.deps.redis.pexpire(keyOf(email), 11.5 * 60_000);
      for (const password of [WRONG, PASSWORD]) {
        const r = await login(email, password);
        const wait = Number(r.headers["retry-after"]);
        expect(wait).toBeGreaterThan(11 * 60);
        expect(wait).toBeLessThanOrEqual(690);
        const headers = Object.fromEntries(Object.entries(r.headers).filter(
          ([k]) => !["date", "x-request-id", "ratelimit", "ratelimit-policy", "retry-after"].includes(k)));
        answers.push({ status: r.status, body: r.body, headers });
      }
    }
    expect(answers[0]).toMatchObject({
      status: 429,
      body: { error: {
        code: "ACCOUNT_LIMITED",
        message: "Too many failed sign-ins for this address. Try again in 12 minutes, or reset your password.",
      } },
    });
    for (const a of answers) expect(a).toEqual(answers[0]);
  }, 60_000);

  it("the window starts at the first failure, and refusals don't extend it", async () => {
    const email = uniqueEmail("window");
    await failures(email, 1);
    expect(await t.deps.redis.pttl(keyOf(email))).toBeGreaterThan(WINDOW_MS - 60_000);
    await t.deps.redis.pexpire(keyOf(email), 100_000);
    await failures(email, 1);
    expect(await t.deps.redis.pttl(keyOf(email))).toBeLessThanOrEqual(100_000);
    await fill(email, 8, 50_000);
    for (let i = 0; i < 3; i++) expect((await login(email)).status).toBe(429);
    const left = await t.deps.redis.pttl(keyOf(email));
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(50_000);
    expect(await count(email)).toBe(10);
    await t.deps.redis.pexpire(keyOf(email), 1);
    await new Promise((r) => setTimeout(r, 20));
    await failures(email, 1);
  });

  it("a count without an expiry gets one", async () => {
    const email = uniqueEmail("stuck");
    await fill(email);
    await t.deps.redis.persist(keyOf(email));
    expect((await login(email)).headers["retry-after"]).toBe("900");
    expect(await t.deps.redis.pttl(keyOf(email))).toBeGreaterThan(0);
  });

  it("a successful sign-in clears the count", async () => {
    const u = await member();
    await fill(u.email, 9);
    expect((await login(u.email, PASSWORD)).status).toBe(200);
    expect(await count(u.email)).toBe(0);
  });

  it("of 15 parallel guesses exactly 10 are checked", async () => {
    const email = uniqueEmail("burst");
    const codes = (await Promise.all(Array.from({ length: 15 }, () => login(email)))).map(code);
    expect(codes.filter((c) => c === "INVALID_CREDENTIALS")).toHaveLength(10);
    expect(codes.filter((c) => c === "ACCOUNT_LIMITED")).toHaveLength(5);
  }, 60_000);

  it("a known browser gets in while the account is limited, and has its own limit", async () => {
    const u = await member();
    const res = await login(u.email, PASSWORD);
    const raw = (res.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("ka_kb="))!;
    expect(raw).toMatch(/Max-Age=15552000; Path=\/api\/v2\/auth;.*HttpOnly.*SameSite=Strict/);
    const kb = cookieValue(res, "ka_kb")!;
    await fill(u.email);
    expect(code(await login(u.email, PASSWORD))).toBe("ACCOUNT_LIMITED");

    const again = await known(u.email, kb);
    expect(again.split(".")[0]).toBe(kb.split(".")[0]);
    // Its sign-in gives the others no new attempts.
    expect(await count(u.email)).toBe(10);
    await failures(u.email, 10, again);
    const own = await login(u.email, PASSWORD, kb);
    expect(own.status).toBe(429);
    expect(code(own)).toBe("ACCOUNT_LIMITED");
  }, 60_000);

  it("another account's or a changed cookie counts as none", async () => {
    const [u, other] = [await member(), await member()];
    const [mine, theirs] = [await known(u.email), await known(other.email)];
    await fill(u.email);
    const changed = (mine[0] === "A" ? "B" : "A") + mine.slice(1);
    for (const kb of [theirs, changed, "nonsense"]) {
      const r = await login(u.email, PASSWORD, kb);
      expect(code(r)).toBe("ACCOUNT_LIMITED");
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
    expect((await login(u.email, PASSWORD, mine)).status).toBe(200);
  });

  it("failures set no cookie, and signing out keeps it", async () => {
    const u = await member();
    expect((await login(u.email)).headers["set-cookie"]).toBeUndefined();
    const kb = await known(u.email);
    const out = await client(t.app).post("/api/v2/auth/logout").set("Cookie", `ka_kb=${encodeURIComponent(kb)}`);
    expect(out.status).toBe(204);
    expect(cookieValue(out, "ka_kb")).toBeUndefined();
  });

  it("a password reset clears the count and makes the browser known", async () => {
    const u = await member();
    await fill(u.email);
    const token = await resetToken(u);
    const res = await client(t.app).post("/api/v2/auth/reset-password").send({ token, password: "staple gun orchard" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ linked: [], apiTokens: 0 });
    expect(await count(u.email)).toBe(0);
    const kb = cookieValue(res, "ka_kb")!;
    await fill(u.email);
    expect((await login(u.email, "staple gun orchard", kb)).status).toBe(200);

    const failed = await client(t.app).post("/api/v2/auth/reset-password").send({ token, password: "another password" });
    expect(failed.status).toBe(400);
    expect(failed.headers["set-cookie"]).toBeUndefined();
    expect(await count(u.email)).toBe(10);
  });

  it("signing in and sending the link again share the count, in any spelling", async () => {
    const email = uniqueEmail("shared");
    await fill(email, 7);
    expect(code(await login(email))).toBe("INVALID_CREDENTIALS");
    expect(code(await resend(` ${email.toUpperCase()} `))).toBe("INVALID_CREDENTIALS");
    expect(code(await login(` ${email.toUpperCase()} `))).toBe("INVALID_CREDENTIALS");
    for (const r of [await login(email), await resend(email)]) {
      expect(r.status).toBe(429);
      expect(code(r)).toBe("ACCOUNT_LIMITED");
      expect(r.headers["retry-after"]).toBeTruthy();
    }
  });

  it("the password of an unconfirmed sign-up is no failure, and clears nothing", async () => {
    const email = uniqueEmail("pending");
    expect((await client(t.app).post("/api/v2/auth/register").send({ email, password: PASSWORD })).status).toBe(201);
    await fill(email, 9);
    const r = await login(email, PASSWORD);
    expect(code(r)).toBe("EMAIL_NOT_CONFIRMED");
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect(await count(email)).toBe(9);
    expect((await resend(email, PASSWORD)).status).toBe(202);
    expect(await count(email)).toBe(9);
    expect(await t.deps.redis.pttl(keyOf(email))).toBeGreaterThan(0);
    await failures(email, 1);
    expect(code(await login(email, PASSWORD))).toBe("ACCOUNT_LIMITED");
  });

  it("no Redis key holds the address", async () => {
    const email = uniqueEmail("private");
    await failures(email, 1);
    expect(await count(email)).toBe(1);
    const id = email.slice("private-".length, email.indexOf("@"));
    expect((await t.deps.redis.keys("*")).filter((k) => k.toLowerCase().includes(id))).toEqual([]);
  });

  it("without Redis the password still decides", async () => {
    const u = await member();
    const down = await makeApp({ REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0` });
    try {
      for (let i = 0; i < 11; i++) expect((await login(u.email, WRONG, undefined, down.app)).status).toBe(401);
      expect((await login(u.email, PASSWORD, undefined, down.app)).status).toBe(200);
    } finally {
      await down.close();
    }
  }, 60_000);

  it("a Redis error lets the attempt through", async () => {
    const u = await member();
    await t.deps.redis.set(keyOf(u.email), "not a set", "EX", 60);
    expect((await login(u.email)).status).toBe(401);
    expect((await login(u.email, PASSWORD)).status).toBe(200);
  });

  it("a database failure gives the slot back", async () => {
    const url = new URL(env.apiUrl!);
    url.port = String(CLOSED_PORT);
    url.hostname = "127.0.0.1";
    const down = await makeApp({ DATABASE_URL: url.toString() });
    try {
      const fresh = uniqueEmail("dbdown");
      expect((await login(fresh, WRONG, undefined, down.app)).status).toBe(503);
      expect(await t.deps.redis.exists(keyOf(fresh))).toBe(0);
      const email = uniqueEmail("dbdown");
      await fill(email, 9);
      for (let i = 0; i < 2; i++) expect((await login(email, WRONG, undefined, down.app)).status).toBe(503);
      expect(await count(email)).toBe(9);
      expect(await t.deps.redis.pttl(keyOf(email))).toBeGreaterThan(0);
      // At the limit the answer comes without the database.
      await fill(email);
      expect((await login(email, WRONG, undefined, down.app)).status).toBe(429);
    } finally {
      await down.close();
    }
  });
});
