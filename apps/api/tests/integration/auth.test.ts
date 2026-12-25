import { afterAll, beforeAll, expect, it } from "vitest";
import { sha256 } from "../../src/lib/tokens.js";
import {
  CLOSED_PORT, client, closeOwnerDb, confirmEmail, cookieValue, makeApp, ownerDb, sessionCookies, type TestApp, uniqueEmail,
} from "./helpers.js";
import { describeDb, env } from "./setup.js";

const PASSWORD = "correct horse battery";

describeDb("auth", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  /** Signs up and clicks the confirmation link: the answer carries the member's session. */
  const register = async (email = uniqueEmail(), c = client(t.app)) => {
    const r = await c.post("/api/v2/auth/register").send({ email, password: PASSWORD });
    return r.status === 201 ? confirmEmail(t.app, r.body.user.id) : r;
  };
  const refreshWith = (rt: string, c = client(t.app)) =>
    c.post("/api/v2/auth/refresh").set("Cookie", `ka_rt=${encodeURIComponent(rt)}`);
  const ageToken = (rt: string, seconds: number) =>
    ownerDb().query(`UPDATE refresh_tokens SET used_at = used_at - make_interval(secs => $2) WHERE token_hash = $1`, [
      sha256(rt),
      seconds,
    ]);

  it("confirming sets a session", async () => {
    const email = uniqueEmail();
    const res = await register(email);
    expect(res.status).toBe(200);
    const at = res.headers["set-cookie"] as unknown as string[];
    expect(at.find((c) => c.startsWith("ka_at="))).toMatch(/Path=\/api;.*HttpOnly.*SameSite=Strict/);
    expect(at.find((c) => c.startsWith("ka_rt="))).toMatch(/Path=\/api\/v2\/auth;.*HttpOnly.*SameSite=Strict/);
    const me = await client(t.app).get("/api/v2/auth/me").set("Cookie", sessionCookies(res));
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ email, isGuest: false, guestExpiresAt: null });
  });

  it("me without a session is 401", async () => {
    const me = await client(t.app).get("/api/v2/auth/me");
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("email is case-insensitive", async () => {
    const id = crypto.randomUUID().slice(0, 8);
    expect((await register(`Bob-${id}@Example.io`)).status).toBe(200);
    const login = await client(t.app).post("/api/v2/auth/login").send({ email: `bob-${id}@example.io`, password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.user.email).toBe(`bob-${id}@example.io`);
    const again = await register(`  BOB-${id}@example.io `);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("EMAIL_TAKEN");
  });

  it("an email with LIKE wildcards matches only itself", async () => {
    const id = crypto.randomUUID().slice(0, 8);
    expect((await register(`a_b-${id}@example.io`)).status).toBe(200);
    const login = await client(t.app).post("/api/v2/auth/login").send({ email: `axb-${id}@example.io`, password: PASSWORD });
    expect(login.status).toBe(401);
  });

  it("password limits", async () => {
    const short = await client(t.app).post("/api/v2/auth/register").send({ email: uniqueEmail(), password: "1234567" });
    expect(short.status).toBe(400);
    expect(short.body.error.code).toBe("VALIDATION_FAILED");
    const long = await client(t.app).post("/api/v2/auth/register").send({ email: uniqueEmail(), password: "é".repeat(37) });
    expect(long.status).toBe(400);
    const max = await client(t.app).post("/api/v2/auth/register").send({ email: uniqueEmail(), password: "é".repeat(36) });
    expect(max.status).toBe(201);
  });

  it("login does not reveal accounts", async () => {
    const email = uniqueEmail();
    await register(email);
    const wrong = await client(t.app).post("/api/v2/auth/login").send({ email, password: "wrong password" });
    const unknown = await client(t.app).post("/api/v2/auth/login").send({ email: uniqueEmail(), password: "wrong password" });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(wrong.status);
    expect(unknown.body).toEqual(wrong.body);
    expect(wrong.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("refresh rotates", async () => {
    const reg = await register();
    const rt = cookieValue(reg, "ka_rt")!;
    const r1 = await refreshWith(rt);
    expect(r1.status).toBe(204);
    const rt2 = cookieValue(r1, "ka_rt")!;
    expect(rt2).toBeTruthy();
    expect(rt2).not.toBe(rt);
    expect(cookieValue(r1, "ka_at")).toBeTruthy();
    await ageToken(rt, 60);
    const reuse = await refreshWith(rt);
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe("TOKEN_REUSED");
  });

  it("concurrent refresh keeps the session", async () => {
    const reg = await register();
    const rt = cookieValue(reg, "ka_rt")!;
    const results = await Promise.all([refreshWith(rt), refreshWith(rt)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([204, 401]);
    const ok = results.find((r) => r.status === 204)!;
    const lost = results.find((r) => r.status === 401)!;
    expect(lost.body.error.code).toBe("REFRESH_RACE");
    const next = await refreshWith(cookieValue(ok, "ka_rt")!);
    expect(next.status).toBe(204);
  });

  it("reuse revokes the family", async () => {
    const reg = await register();
    const rt = cookieValue(reg, "ka_rt")!;
    const r1 = await refreshWith(rt);
    const rt2 = cookieValue(r1, "ka_rt")!;
    await ageToken(rt, 60);
    expect((await refreshWith(rt)).body.error.code).toBe("TOKEN_REUSED");
    const newer = await refreshWith(rt2);
    expect(newer.status).toBe(401);
    expect(newer.body.error.code).toBe("TOKEN_INVALID");
  });

  it("refresh with an unknown token is TOKEN_INVALID", async () => {
    const res = await refreshWith("nope");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("TOKEN_INVALID");
  });

  it("guest lifecycle", async () => {
    const c = client(t.app);
    const guests = [];
    for (let i = 0; i < 5; i++) {
      const g = await c.post("/api/v2/auth/guest");
      expect(g.status).toBe(201);
      guests.push(g);
    }
    const sixth = await c.post("/api/v2/auth/guest");
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe("RATE_LIMITED");

    const g = guests[0]!;
    const me = await client(t.app).get("/api/v2/auth/me").set("Cookie", sessionCookies(g));
    expect(me.body.user).toMatchObject({ isGuest: true, email: null });
    expect(new Date(me.body.user.guestExpiresAt).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const id = me.body.user.id as string;

    // Activity pushes the expiry forward once less than 23 h are left.
    await ownerDb().query(`UPDATE users SET guest_expires_at = now() + interval '1 hour' WHERE id = $1`, [id]);
    await client(t.app).get("/api/v2/auth/me").set("Cookie", sessionCookies(g));
    const { rows } = await ownerDb().query(`SELECT guest_expires_at FROM users WHERE id = $1`, [id]);
    expect(new Date(rows[0].guest_expires_at).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);

    const email = uniqueEmail("upgraded");
    const up = await client(t.app).post("/api/v2/auth/upgrade").set("Cookie", sessionCookies(g)).send({ email, password: PASSWORD });
    expect(up.status).toBe(200);
    expect(up.body.user).toMatchObject({ id, pendingEmail: email, isGuest: true });
    const confirmed = await confirmEmail(t.app, id);
    expect(confirmed.body.user).toMatchObject({ id, email, isGuest: false, guestExpiresAt: null });
    const login = await client(t.app).post("/api/v2/auth/login").send({ email, password: PASSWORD });
    expect(login.body.user.id).toBe(id);

    const taken = await client(t.app)
      .post("/api/v2/auth/upgrade")
      .set("Cookie", sessionCookies(guests[1]!))
      .send({ email: email.toUpperCase(), password: PASSWORD });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe("EMAIL_TAKEN");
  });

  it("a member cannot upgrade", async () => {
    const reg = await register();
    const up = await client(t.app).post("/api/v2/auth/upgrade").set("Cookie", sessionCookies(reg)).send({ email: uniqueEmail(), password: PASSWORD });
    expect(up.status).toBe(403);
  });

  it("logout revokes", async () => {
    const reg = await register();
    const out = await client(t.app).post("/api/v2/auth/logout").set("Cookie", sessionCookies(reg));
    expect(out.status).toBe(204);
    const cleared = (out.headers["set-cookie"] as unknown as string[]).join("\n");
    expect(cleared).toMatch(/ka_at=;/);
    expect(cleared).toMatch(/ka_rt=;/);
    const r = await refreshWith(cookieValue(reg, "ka_rt")!);
    expect(r.status).toBe(401);
  });

  it("bad origin is refused", async () => {
    const res = await client(t.app)
      .post("/api/v2/auth/login")
      .set("Origin", "https://evil.example")
      .send({ email: uniqueEmail(), password: PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("BAD_ORIGIN");
  });

  it("login works while Redis is down", async () => {
    const email = uniqueEmail();
    expect((await register(email)).status).toBe(200);
    const down = await makeApp({ REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0` });
    try {
      const res = await client(down.app).post("/api/v2/auth/login").send({ email, password: PASSWORD });
      expect(res.status).toBe(200);
    } finally {
      await down.close();
    }
  });

  it("database down → 503 DB_UNAVAILABLE", async () => {
    const url = new URL(env.apiUrl!);
    url.port = String(CLOSED_PORT);
    url.hostname = "127.0.0.1";
    const down = await makeApp({ DATABASE_URL: url.toString() });
    try {
      const reg = await register();
      const res = await client(down.app).get("/api/v2/auth/me").set("Cookie", sessionCookies(reg));
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("DB_UNAVAILABLE");
      const login = await client(down.app).post("/api/v2/auth/login").send({ email: uniqueEmail(), password: PASSWORD });
      expect(login.status).toBe(503);
    } finally {
      await down.close();
    }
  });
});
