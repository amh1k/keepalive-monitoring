import http from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import type request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp, type Deps } from "../../src/app.js";
import { requestReset, resetTag } from "../../src/auth/reset.js";
import { openAccountMail } from "../../src/lib/accountmail.js";
import { addressTag, signLink } from "../../src/lib/links.js";
import type { Logger } from "../../src/lib/log.js";
import { resetAddressKey, sessionsRevokedKey } from "../../src/lib/rediskeys.js";
import { isRevoked } from "../../src/lib/sessions.js";
import {
  client, CLOSED_PORT, closeOwnerDb, cookieValue, makeApp, ORIGIN, ownerDb, sessionCookies, signInGuest, signUp,
  TEST_LINK_SECRET, type TestApp, trackUser, uniqueEmail,
} from "./helpers.js";
import { describeDb, env } from "./setup.js";

const PASSWORD = "correct horse battery"; // signUp's
const NEW_PASSWORD = "staple gun orchard";
const FORGOT = "/api/v2/auth/forgot-password";
const RESET = "/api/v2/auth/reset-password";

type Mail = { kind: string; to: string; link?: string; providers?: string[]; raw: string };

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Sends the request now: supertest waits for someone to await it otherwise. */
const start = (req: request.Test): Promise<request.Response> => req.then((res) => res);

describeDb("password reset", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp({ KA_API_URL: "http://api.test", KA_GITHUB_CLIENT_ID: "x", KA_GITHUB_CLIENT_SECRET: "y" });
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  /** The reset mails queued for a user, oldest first, opened as the notifier does. */
  async function mails(userId: string): Promise<Mail[]> {
    const { rows } = await ownerDb().query(
      `SELECT payload FROM outbox WHERE user_id = $1 AND channel_id IS NULL AND payload->>'kind' <> 'confirm_account'
       ORDER BY created_at, id`, [userId]);
    return rows.map(({ payload }) => {
      const opened = openAccountMail(t.deps.config.encKeys, payload);
      if (!opened) throw new Error("the mail can't be opened");
      return { kind: payload.kind, ...opened, providers: payload.providers, raw: JSON.stringify(payload) };
    });
  }
  const kinds = async (userId: string) => (await mails(userId)).map((m) => m.kind);

  async function member(prefix = "reset") {
    const email = uniqueEmail(prefix);
    return { ...(await signUp(t.app, prefix, email)), email };
  }
  /** Asks for a link and returns its token. */
  async function resetToken(u: { id: string; email: string }): Promise<string> {
    await requestReset(t.deps, u.email);
    const link = (await mails(u.id)).filter((m) => m.kind === "reset_password").at(-1)!.link!;
    return link.slice(link.lastIndexOf("/") + 1);
  }
  async function providerOnly() {
    const email = uniqueEmail("provider");
    const { rows } = await ownerDb().query(
      `INSERT INTO users (email, email_verified_at) VALUES ($1, now()) RETURNING id`, [email]);
    const id = rows[0].id as string;
    trackUser(id);
    await ownerDb().query(
      `INSERT INTO user_identities (provider, provider_subject, user_id, email) VALUES ('github', $1, $2, $3)`,
      [`reset-${id}`, id, email]);
    return { id, email };
  }
  async function pending() {
    const email = uniqueEmail("pending");
    const res = await client(t.app).post("/api/v2/auth/register").send({ email, password: PASSWORD });
    expect(res.status).toBe(201);
    return { id: res.body.user.id as string, email };
  }

  const forgot = (email: string, app = t.app) => client(app).post(FORGOT).send({ email });
  const reset = (token: string, password = NEW_PASSWORD, app = t.app) => client(app).post(RESET).send({ token, password });
  const login = (email: string, password: string) => client(t.app).post("/api/v2/auth/login").send({ email, password });
  const refresh = (cookie: string) => client(t.app).post("/api/v2/auth/refresh").set("Cookie", cookie);
  const me = (cookie: string, app = t.app) => client(app).get("/api/v2/auth/me").set("Cookie", cookie);
  const usableTokens = async (userId: string) =>
    Number((await ownerDb().query(
      `SELECT count(*) FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL AND used_at IS NULL AND expires_at > now()`,
      [userId])).rows[0].count);

  /** Runs fn while a raw connection holds what `sql` locks. fn calls release(); it also happens at the end. */
  async function holding(
    sql: string, params: unknown[], fn: (h: { pid: number; release: () => Promise<void> }) => Promise<void>,
  ) {
    const c = new pg.Client({ connectionString: env.ownerUrl });
    await c.connect();
    let open = false;
    const release = async () => {
      if (!open) return;
      open = false;
      await c.query("COMMIT");
    };
    try {
      const pid = (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      await c.query("BEGIN");
      open = true;
      await c.query(sql, params);
      await fn({ pid, release });
    } finally {
      await release().finally(() => c.end());
    }
  }
  /** The backend waiting for a lock that `pid` holds, once there is one. */
  async function blockedBy(pid: number, what: string): Promise<number> {
    let found: number | undefined;
    await until(async () => {
      const { rows } = await ownerDb().query(
        `SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`, [pid]);
      found = rows[0]?.pid;
      return found !== undefined;
    }, what);
    return found!;
  }
  const LOCK_TOKENS = "SELECT 1 FROM refresh_tokens WHERE user_id = $1 FOR UPDATE";

  it("forgot password answers the same for known, unknown, provider-only and pending addresses", async () => {
    const addresses = [
      (await member()).email, uniqueEmail("unknown"), (await providerOnly()).email, (await pending()).email,
    ];
    const answers = [];
    for (const email of addresses) {
      const res = await forgot(email);
      const headers = Object.fromEntries(Object.entries(res.headers).filter(
        ([k]) => !["date", "x-request-id", "ratelimit", "ratelimit-policy"].includes(k)));
      answers.push({ status: res.status, body: res.body, headers });
    }
    expect(answers[0]).toMatchObject({ status: 202, body: { sent: true } });
    for (const a of answers) expect(a).toEqual(answers[0]);
  });

  it("forgot password answers before the lookup", async () => {
    const u = await member();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let asked = false;
    const prisma = new Proxy(t.deps.prisma, {
      get: (o, k) => {
        const v = (o as any)[k];
        if (k !== "$queryRaw") return v;
        return async (...a: unknown[]) => {
          asked = true;
          await gate;
          return (o as any).$queryRaw(...a);
        };
      },
    }) as Deps["prisma"];
    try {
      const res = await forgot(u.email, createApp({ ...t.deps, prisma }));
      expect(res.status).toBe(202);
      await until(() => asked, "the lookup started");
      expect(await kinds(u.id)).toEqual([]);
    } finally {
      open();
    }
    await until(async () => (await kinds(u.id)).length === 1, "the mail was queued");
  });

  it("forgot password refuses what isn't an email, and too many requests from one address", async () => {
    const c = client(t.app);
    const bad = await c.post(FORGOT).send({ email: "nope" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_FAILED");
    expect((await c.post(FORGOT).send({ email: uniqueEmail(), extra: 1 })).status).toBe(400);
    for (let i = 0; i < 18; i++) await c.post(FORGOT).send({ email: "nope" });
    const last = await c.post(FORGOT).send({ email: uniqueEmail() });
    expect(last.status).toBe(429);
    expect(last.body.error.code).toBe("RATE_LIMITED");
  });

  it("queues the right mail", async () => {
    const known = await member();
    await requestReset(t.deps, known.email);
    const [mail, ...rest] = await mails(known.id);
    expect(rest).toEqual([]);
    expect(mail).toMatchObject({ kind: "reset_password", to: known.email });
    expect(mail!.link!.startsWith(`${ORIGIN}/reset-password/`)).toBe(true);
    // Neither the address nor the link is readable in the row.
    expect(mail!.raw).not.toContain(known.email);
    expect(mail!.raw).not.toContain("/reset-password/");

    const gh = await providerOnly();
    await requestReset(t.deps, gh.email);
    const [named] = await mails(gh.id);
    expect(named).toMatchObject({ kind: "reset_provider_only", to: gh.email, providers: ["github"] });
    expect(named!.link).toBeUndefined();

    const waiting = await pending();
    await requestReset(t.deps, waiting.email);
    expect(await kinds(waiting.id)).toEqual([]);

    // No password and no provider.
    const bare = await providerOnly();
    await ownerDb().query(`DELETE FROM user_identities WHERE user_id = $1`, [bare.id]);
    await requestReset(t.deps, bare.email);
    expect(await kinds(bare.id)).toEqual([]);

    const all = async () => (await ownerDb().query(`SELECT count(*) FROM outbox WHERE payload->>'kind' LIKE 'reset%'`)).rows[0].count;
    const before = await all();
    await requestReset(t.deps, uniqueEmail("unknown"));
    expect(await all()).toBe(before);
  });

  it("the address may be typed in capitals", async () => {
    const u = await member();
    expect((await forgot(` ${u.email.toUpperCase()} `)).status).toBe(202);
    await until(async () => (await kinds(u.id)).length === 1, "the mail was queued");
  });

  it("the fourth request in an hour queues nothing", async () => {
    const u = await member();
    for (let i = 0; i < 3; i++) await requestReset(t.deps, u.email);
    expect(await kinds(u.id)).toHaveLength(3);
    await requestReset(t.deps, u.email);
    expect(await kinds(u.id)).toHaveLength(3);
    expect((await forgot(u.email)).status).toBe(202);
    const key = resetAddressKey(addressTag(u.email), new Date());
    await until(async () => (await t.deps.redis.get(key)) === "5", "the fifth request was counted");
    expect(await t.deps.redis.ttl(key)).toBeGreaterThan(0);
    expect(await kinds(u.id)).toHaveLength(3);
  });

  it("a reset link works once", async () => {
    const u = await member();
    const [first, second] = [await resetToken(u), await resetToken(u)];
    const weak = await reset(first, "short");
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe("VALIDATION_FAILED");

    const ok = await reset(first);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ linked: [], apiTokens: 0 });
    // No session. The one cookie marks the browser as known to the sign-in limit.
    expect((ok.headers["set-cookie"] as unknown as string[]).map((c) => c.split("=")[0])).toEqual(["ka_kb"]);
    // Both links carry the same tag, so the other one is dead too.
    for (const token of [first, second]) {
      const again = await reset(token, "another password");
      expect(again.status).toBe(400);
      expect(again.body).toEqual({ error: expect.objectContaining({ code: "LINK_INVALID" }) });
    }
    expect(await kinds(u.id)).toEqual(["reset_password", "reset_password", "password_changed"]);
    expect((await mails(u.id)).at(-1)!.to).toBe(u.email);
    expect((await login(u.email, PASSWORD)).body.error.code).toBe("INVALID_CREDENTIALS");
    expect((await login(u.email, NEW_PASSWORD)).status).toBe(200);
  });

  it("a reset keeps linked sign-ins and API tokens, and says so", async () => {
    const u = await member();
    await ownerDb().query(
      `INSERT INTO user_identities (provider, provider_subject, user_id, email) VALUES ('github', $1, $2, 'typed@evil.example')`,
      [`keeps-${u.id}`, u.id]);
    for (const [name, revoked] of [["typed one", false], ["typed two", false], ["typed old", true]] as const) {
      await ownerDb().query(
        `INSERT INTO api_tokens (user_id, name, token_prefix, token_hash, revoked_at)
         VALUES ($1, $2, 'ka_abcd', sha256($3::bytea), CASE WHEN $4 THEN now() END)`,
        [u.id, name, Buffer.from(`${u.id}:${name}`), revoked]);
    }
    await ownerDb().query("UPDATE api_tokens SET scopes = '{read}' WHERE user_id = $1 AND name <> 'typed one'", [u.id]);
    // Without the MCP server a token for reading opens nothing.
    expect((await reset(await resetToken(u))).body).toEqual({ linked: ["github"], apiTokens: 1 });
    t.deps.config.mcp = true;
    const token = await resetToken(u);
    const weak = await reset(token, "short");
    expect(weak.status).toBe(400);
    expect(JSON.stringify(weak.body)).not.toMatch(/github|apiTokens/);

    const ok = await reset(token);
    t.deps.config.mcp = false;
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ linked: ["github"], apiTokens: 2, readTokens: 1 });
    const raw = JSON.parse((await mails(u.id)).at(-1)!.raw);
    expect(raw).toMatchObject({
      kind: "password_changed", providers: ["github"], apiTokens: 2, readTokens: 1, link: `${ORIGIN}/app/settings`,
    });
    expect(JSON.stringify(raw)).not.toMatch(/typed|ka_abcd/);

    const again = await reset(token, "another password");
    expect(again.status).toBe(400);
    expect(JSON.stringify(again.body)).not.toMatch(/github|apiTokens/);
    const { rows } = await ownerDb().query(
      `SELECT (SELECT count(*) FROM user_identities WHERE user_id = $1)::int AS linked,
              (SELECT count(*) FROM api_tokens WHERE user_id = $1 AND revoked_at IS NULL)::int AS tokens`, [u.id]);
    expect(rows[0]).toEqual({ linked: 1, tokens: 2 });
  });

  it("an expired, forged or foreign link is refused", async () => {
    const u = await member();
    const expired = await reset(signLink(TEST_LINK_SECRET, "reset-password", `${u.id}:x`, -1));
    expect(expired.status).toBe(410);
    expect(expired.body.error.code).toBe("LINK_EXPIRED");
    const { rows } = await ownerDb().query(`SELECT password_hash FROM users WHERE id = $1`, [u.id]);
    const subject = `${u.id}:${resetTag({ id: u.id, passwordHash: rows[0].password_hash, email: u.email })}`;
    const bad = [
      "", "nope",
      signLink(TEST_LINK_SECRET, "confirm-account", subject, 3600),
      signLink("another-secret-another-secret-another", "reset-password", subject, 3600),
      signLink(TEST_LINK_SECRET, "reset-password", u.id, 3600),
    ];
    for (const token of bad) {
      const res = await reset(token);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("LINK_INVALID");
    }
    expect((await login(u.email, PASSWORD)).status).toBe(200);
  });

  it("no link works for an account without a password, or for a guest", async () => {
    const gh = await providerOnly();
    for (const passwordHash of ["", "null", "undefined"]) {
      const tag = resetTag({ id: gh.id, passwordHash, email: gh.email });
      const res = await reset(signLink(TEST_LINK_SECRET, "reset-password", `${gh.id}:${tag}`, 60));
      expect(res.body.error.code).toBe("LINK_INVALID");
    }
    const { rows } = await ownerDb().query(`SELECT password_hash FROM users WHERE id = $1`, [gh.id]);
    expect(rows[0].password_hash).toBeNull();

    const guest = await pending();
    const hash = (await ownerDb().query(`SELECT password_hash FROM users WHERE id = $1`, [guest.id])).rows[0].password_hash;
    const tag = resetTag({ id: guest.id, passwordHash: hash, email: guest.email });
    const res = await reset(signLink(TEST_LINK_SECRET, "reset-password", `${guest.id}:${tag}`, 60));
    expect(res.body.error.code).toBe("LINK_INVALID");
  });

  it("a reset confirms the address of an old member", async () => {
    const u = await member();
    await ownerDb().query(`UPDATE users SET email_verified_at = NULL WHERE id = $1`, [u.id]);
    expect((await reset(await resetToken(u))).status).toBe(200);
    const { rows } = await ownerDb().query(`SELECT email_verified_at FROM users WHERE id = $1`, [u.id]);
    expect(rows[0].email_verified_at).not.toBeNull();
  });

  it("two parallel resets change the password once", async () => {
    const u = await member();
    const token = await resetToken(u);
    const passwords = ["first new password", "second new password"];
    let results: request.Response[] = [];
    // Both reach the UPDATE while the row is locked, so both compared the old hash.
    await holding("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [u.id], async ({ release }) => {
      const both = Promise.all(passwords.map((p) => start(reset(token, p))));
      await until(async () => (await ownerDb().query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`)).rows[0].n === 2, "both resets wait");
      await release();
      results = await both;
    });
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(results.find((r) => r.status === 400)!.body.error.code).toBe("LINK_INVALID");
    expect((await kinds(u.id)).filter((k) => k === "password_changed")).toHaveLength(1);
    const won = results.findIndex((r) => r.status === 200);
    expect((await login(u.email, passwords[won]!)).status).toBe(200);
    expect((await login(u.email, passwords[1 - won]!)).status).toBe(401);
  });

  it("a link dies when the password or the email changes", async () => {
    const a = await member();
    const tokenA = await resetToken(a);
    await ownerDb().query(`UPDATE users SET password_hash = 'another hash' WHERE id = $1`, [a.id]);
    expect((await reset(tokenA)).body.error?.code).toBe("LINK_INVALID");

    const b = await member();
    const tokenB = await resetToken(b);
    await ownerDb().query(`UPDATE users SET email = $2 WHERE id = $1`, [b.id, uniqueEmail("moved")]);
    expect((await reset(tokenB)).body.error?.code).toBe("LINK_INVALID");
  });

  it("reset ends every session", async () => {
    const u = await member();
    const second = await login(u.email, PASSWORD);
    expect(second.status).toBe(200);
    const devices = [u.cookie, sessionCookies(second)];
    for (const cookie of devices) expect((await me(cookie)).status).toBe(200);
    const other = await member();

    expect((await reset(await resetToken(u))).status).toBe(200);
    for (const cookie of devices) {
      const res = await refresh(cookie);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("TOKEN_INVALID");
      const old = await me(cookie);
      expect(old.status).toBe(401);
      expect(old.body.error.code).toBe("UNAUTHENTICATED");
    }
    expect(await usableTokens(u.id)).toBe(0);
    expect((await me(other.cookie)).status).toBe(200);
  });

  it("a revoked access token can't start linking a provider", async () => {
    const u = await member();
    const link = () =>
      client(t.app).post("/api/v2/auth/oauth/github/start").set("Cookie", u.cookie).send({ link: true });
    expect((await link()).status).toBe(200);
    expect((await reset(await resetToken(u))).status).toBe(200);
    const res = await link();
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("the marker covers its own second and outlives an access token", async () => {
    const g = await signInGuest(t.app);
    await t.deps.redis.set(sessionsRevokedKey(g.id), "1000", "EX", 60);
    expect(await isRevoked(t.deps, { sub: g.id, iat: 999 })).toBe(true);
    expect(await isRevoked(t.deps, { sub: g.id, iat: 1000 })).toBe(true);
    expect(await isRevoked(t.deps, { sub: g.id, iat: 1001 })).toBe(false);

    const u = await member();
    expect(await isRevoked(t.deps, { sub: u.id, iat: 1 })).toBe(false);
    expect((await reset(await resetToken(u))).status).toBe(200);
    expect(await t.deps.redis.get(sessionsRevokedKey(u.id))).toMatch(/^\d{10}$/);
    const ttl = await t.deps.redis.ttl(sessionsRevokedKey(u.id));
    expect(ttl).toBeGreaterThan(14 * 60);
    expect(ttl).toBeLessThanOrEqual(15 * 60);
  });

  it("an open live stream closes after a reset", async () => {
    const u = await member();
    const { rows } = await ownerDb().query(
      `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'reset', 'https://example.com') RETURNING id`, [u.id]);
    const token = await resetToken(u);
    const server = createApp(t.deps, { heartbeatMs: 50 }).listen(0);
    try {
      await new Promise<void>((r) => server.once("listening", () => r()));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2/live?monitors=${rows[0].id}`;
      let text = "";
      let closed = false;
      await new Promise<void>((resolve, reject) => {
        http.get(url, { headers: { Cookie: u.cookie } }, (res) => {
          res.setEncoding("utf8");
          res.on("data", (d: string) => (text += d));
          res.on("close", () => (closed = true));
          resolve();
        }).on("error", reject);
      });
      await until(() => text.includes("event: ready") && text.includes(": ping"), "the stream is ready");
      expect(closed).toBe(false);
      expect((await reset(token)).status).toBe(200);
      await until(() => closed, "the stream closed", 1000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("a refresh racing a reset does not survive: the reset is first", async () => {
    const u = await member();
    const token = await resetToken(u);
    // The reset stops at its second statement, with the users row changed and locked.
    await holding(LOCK_TOKENS, [u.id], async ({ pid, release }) => {
      const resetting = start(reset(token));
      const resetPid = await blockedBy(pid, "the reset waits for the refresh tokens");
      const refreshing = start(refresh(u.cookie));
      await blockedBy(resetPid, "the refresh waits for the reset");
      await release();
      expect((await resetting).status).toBe(200);
      const res = await refreshing;
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("TOKEN_INVALID");
      expect(res.headers["set-cookie"]).toBeUndefined();
    });
    expect(await usableTokens(u.id)).toBe(0);
  });

  it("a refresh racing a reset does not survive: the refresh is first", async () => {
    const u = await member();
    const token = await resetToken(u);
    // The refresh stops at its rotation, holding the lock on the users row.
    await holding(LOCK_TOKENS, [u.id], async ({ pid, release }) => {
      const refreshing = start(refresh(u.cookie));
      const refreshPid = await blockedBy(pid, "the refresh waits for its token");
      const resetting = start(reset(token));
      await blockedBy(refreshPid, "the reset waits for the refresh");
      await release();
      const res = await refreshing;
      expect(res.status).toBe(204);
      expect((await resetting).status).toBe(200);
      expect((await refresh(sessionCookies(res))).body.error.code).toBe("TOKEN_INVALID");
      expect((await me(sessionCookies(res))).status).toBe(401);
    });
    expect(await usableTokens(u.id)).toBe(0);
  });

  it("a login racing a reset does not survive: the reset is first", async () => {
    const u = await member();
    const token = await resetToken(u);
    await holding(LOCK_TOKENS, [u.id], async ({ pid, release }) => {
      const resetting = start(reset(token));
      const resetPid = await blockedBy(pid, "the reset waits for the refresh tokens");
      const signingIn = start(login(u.email, PASSWORD));
      await blockedBy(resetPid, "the login waits for the reset");
      await release();
      expect((await resetting).status).toBe(200);
      const res = await signingIn;
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("INVALID_CREDENTIALS");
      expect(cookieValue(res, "ka_at")).toBeUndefined();
    });
    expect(await usableTokens(u.id)).toBe(0);
  });

  it("a login racing a reset does not survive: the login is first", async () => {
    const u = await member();
    const token = await resetToken(u);
    // SHARE lets others read and stops the login at its INSERT, holding the lock on the users row.
    await holding("LOCK TABLE refresh_tokens IN SHARE MODE", [], async ({ pid, release }) => {
      const signingIn = start(login(u.email, PASSWORD));
      const loginPid = await blockedBy(pid, "the login waits to insert its session");
      const resetting = start(reset(token));
      await blockedBy(loginPid, "the reset waits for the login");
      await release();
      expect((await resetting).status).toBe(200);
      const res = await signingIn;
      expect(res.status).toBe(200);
      expect((await refresh(sessionCookies(res))).body.error.code).toBe("TOKEN_INVALID");
      expect((await me(sessionCookies(res))).status).toBe(401);
    });
    expect(await usableTokens(u.id)).toBe(0);
  }, 30_000);

  it("a session started after the reset works", async () => {
    const u = await member();
    expect((await reset(await resetToken(u))).status).toBe(200);
    const marker = Number(await t.deps.redis.get(sessionsRevokedKey(u.id)));
    // iat has whole seconds, so a sign-in in the reset's own second counts as revoked.
    await until(() => Math.floor(Date.now() / 1000) > marker, "the next second");
    const res = await login(u.email, NEW_PASSWORD);
    expect(res.status).toBe(200);
    expect((await me(sessionCookies(res))).status).toBe(200);
    expect((await refresh(sessionCookies(res))).status).toBe(204);
  });

  it("Redis down: the reset still works", async () => {
    const u = await member();
    const down = await makeApp({ REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0` });
    try {
      await requestReset(down.deps, u.email);
      expect(await kinds(u.id)).toEqual(["reset_password"]);
      expect((await reset(await resetToken(u), NEW_PASSWORD, down.app)).status).toBe(200);
      expect(await usableTokens(u.id)).toBe(0);
      expect((await refresh(u.cookie)).body.error.code).toBe("TOKEN_INVALID");
      // The old access token lives on until it expires: nothing says it was revoked.
      expect((await me(u.cookie, down.app)).status).toBe(200);
    } finally {
      await down.close();
    }
  });

  it("logs contain no address, token or link, also when the database fails", async () => {
    const u = await member();
    const lines: string[] = [];
    const add = (m: string, f?: object) => void lines.push(JSON.stringify({ m, ...f }));
    const log: Logger = { info: add, warn: add, error: add };
    const app = createApp({ ...t.deps, log });
    expect((await forgot(u.email, app)).status).toBe(202);
    await until(async () => (await kinds(u.id)).length === 1, "the mail was queued");
    const token = await resetToken(u);
    expect((await reset(token, NEW_PASSWORD, app)).status).toBe(200);
    expect((await reset(token, NEW_PASSWORD, app)).status).toBe(400);

    const prisma = new Proxy(t.deps.prisma, {
      get: (o, k) => k === "$queryRaw"
        ? async () => { throw Object.assign(new Error(`Raw query failed: "${u.email}" ${token}`), { code: "P2010" }); }
        : (o as any)[k],
    }) as Deps["prisma"];
    const broken = createApp({ ...t.deps, log, prisma });
    expect((await forgot(u.email, broken)).status).toBe(202);
    await until(() => lines.some((l) => l.includes("reset request failed")), "the failure was logged");
    expect((await reset(token, NEW_PASSWORD, broken)).status).toBe(500);

    const all = lines.join("\n");
    expect(all).toContain(FORGOT);
    expect(all).toContain("P2010");
    expect(all).not.toContain(u.email);
    expect(all).not.toContain(token);
    expect(all).not.toContain("/reset-password/");
  });
});
