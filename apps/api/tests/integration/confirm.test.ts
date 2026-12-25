import { afterAll, beforeAll, expect, it } from "vitest";
import { resetTag } from "../../src/auth/reset.js";
import { signLink } from "../../src/lib/links.js";
import {
  client, closeOwnerDb, confirmationLink, confirmEmail, linkToken, makeApp, ownerDb, sessionCookies, signInGuest,
  TEST_LINK_SECRET, type TestApp, uniqueEmail,
} from "./helpers.js";
import { describeDb } from "./setup.js";

const PASSWORD = "correct horse battery";

describeDb("email confirmation", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const register = (email: string, cookie?: string) => {
    const r = client(t.app).post("/api/v2/auth/register");
    if (cookie) r.set("Cookie", cookie);
    return r.send({ email, password: PASSWORD });
  };
  const login = (email: string, password = PASSWORD) => client(t.app).post("/api/v2/auth/login").send({ email, password });
  const sends = async (userId: string) =>
    Number((await ownerDb().query(`SELECT count(*) FROM outbox WHERE user_id = $1 AND channel_id IS NULL`, [userId])).rows[0].count);

  it("sign-up leaves a guest with a pending email and mails a link without the address in clear", async () => {
    const email = uniqueEmail("signup");
    const res = await register(email);
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ isGuest: true, email: null, pendingEmail: email, emailConfirmed: false });
    const { rows } = await ownerDb().query(
      `SELECT payload::text AS p FROM outbox WHERE user_id = $1 AND channel_id IS NULL`, [res.body.user.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].p).toContain("/confirm-account/");
    expect(rows[0].p).not.toContain(email);
  });

  it("password sign-in before confirming says to confirm first", async () => {
    const email = uniqueEmail("early");
    await register(email);
    const res = await login(email);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("EMAIL_NOT_CONFIRMED");
    const wrong = await login(email, "wrong password!");
    expect(wrong.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("clicking the link makes the guest a member, keeps its monitors, and signs in", async () => {
    const g = await signInGuest(t.app);
    await ownerDb().query(`INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'mine', 'https://example.com')`, [g.id]);
    const email = uniqueEmail("save");
    const up = await client(t.app).post("/api/v2/auth/upgrade").set("Cookie", g.cookie).send({ email, password: PASSWORD });
    expect(up.status).toBe(200);
    expect(up.body.user).toMatchObject({ id: g.id, isGuest: true, pendingEmail: email });

    const ok = await confirmEmail(t.app, g.id);
    expect(ok.status).toBe(200);
    expect(ok.body.user).toMatchObject({ id: g.id, email, isGuest: false, emailConfirmed: true, pendingEmail: null });
    const me = await client(t.app).get("/api/v2/auth/me").set("Cookie", sessionCookies(ok));
    expect(me.body.user.id).toBe(g.id);
    const mons = await ownerDb().query(`SELECT name FROM monitors WHERE user_id = $1 AND NOT is_demo AND deleted_at IS NULL`, [g.id]);
    expect(mons.rows.map((r) => r.name)).toEqual(["mine"]);
    expect((await login(email)).status).toBe(200);
  });

  const click = (token: string, cookie?: string) => {
    const r = client(t.app).post("/api/v2/auth/confirm-email");
    if (cookie) r.set("Cookie", cookie);
    return r.send({ token });
  };
  const usedLink = (res: Awaited<ReturnType<typeof click>>) => {
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: "ALREADY_CONFIRMED", message: "This address is already confirmed. Sign in to continue.",
    });
    expect(res.headers["set-cookie"]).toBeUndefined();
  };
  const sessions = async (userId: string) =>
    Number((await ownerDb().query(`SELECT count(*) FROM refresh_tokens WHERE user_id = $1`, [userId])).rows[0].count);

  it("a used link starts no session and moves no guest", async () => {
    const r = await register(uniqueEmail("twice"));
    const id = r.body.user.id as string;
    const token = linkToken(await confirmationLink(id));
    expect((await click(token)).status).toBe(200);
    const before = await sessions(id);
    const g = await signInGuest(t.app);
    usedLink(await click(token));
    usedLink(await click(token, g.cookie));
    expect(await sessions(id)).toBe(before);
    expect((await ownerDb().query(`SELECT is_guest FROM users WHERE id = $1`, [g.id])).rows).toEqual([{ is_guest: true }]);
  });

  it("two clicks at once start one session", async () => {
    const r = await register(uniqueEmail("both"));
    const token = linkToken(await confirmationLink(r.body.user.id));
    const both = await Promise.all([click(token), click(token)]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    usedLink(both.find((x) => x.status === 409)!);
  });

  it("an address confirmed by a password reset meanwhile counts as confirmed", async () => {
    const email = uniqueEmail("byreset");
    const r = await register(email);
    const id = r.body.user.id as string;
    // A member from before confirmations, with an unused link.
    await ownerDb().query(
      `UPDATE users SET email = pending_email, pending_email = NULL, is_guest = false, guest_expires_at = NULL WHERE id = $1`, [id]);
    const token = linkToken(await confirmationLink(id));
    const { rows } = await ownerDb().query(`SELECT password_hash FROM users WHERE id = $1`, [id]);
    const tag = resetTag({ id, passwordHash: rows[0].password_hash, email });
    const reset = await client(t.app).post("/api/v2/auth/reset-password")
      .send({ token: signLink(TEST_LINK_SECRET, "reset-password", `${id}:${tag}`, 60), password: "staple gun orchard" });
    expect(reset.status).toBe(200);
    usedLink(await click(token));
  });

  it("a pending email reserves nothing: the first click wins, the other link stops working", async () => {
    const email = uniqueEmail("race");
    const a = await register(email);
    const b = await register(email);
    expect(b.status).toBe(201);
    const linkA = await confirmationLink(a.body.user.id);
    expect((await confirmEmail(t.app, b.body.user.id)).status).toBe(200);
    const late = await client(t.app).post("/api/v2/auth/confirm-email").send({ token: linkToken(linkA) });
    expect(late.status).toBe(400);
    expect(late.body.error.code).toBe("LINK_INVALID");
    // The losing sign-up no longer waits on the address, so its password says nothing about it.
    expect((await login(email)).status).toBe(200);
  });

  it("a link for an address the guest no longer holds is refused", async () => {
    const g = await signInGuest(t.app);
    const first = uniqueEmail("old");
    await client(t.app).post("/api/v2/auth/upgrade").set("Cookie", g.cookie).send({ email: first, password: PASSWORD });
    const oldLink = await confirmationLink(g.id);
    await client(t.app).post("/api/v2/auth/upgrade").set("Cookie", g.cookie).send({ email: uniqueEmail("new"), password: PASSWORD });
    const res = await client(t.app).post("/api/v2/auth/confirm-email").send({ token: linkToken(oldLink) });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("LINK_INVALID");
  });

  it("an expired or forged link is refused", async () => {
    const r = await register(uniqueEmail("exp"));
    const expired = signLink(TEST_LINK_SECRET, "confirm-account", `${r.body.user.id}:x`, -1);
    expect((await client(t.app).post("/api/v2/auth/confirm-email").send({ token: expired })).body.error.code).toBe("LINK_EXPIRED");
    const forged = signLink(TEST_LINK_SECRET, "verify-email", `${r.body.user.id}:x`, 3600);
    expect((await client(t.app).post("/api/v2/auth/confirm-email").send({ token: forged })).body.error.code).toBe("LINK_INVALID");
  });

  it("sign-up for an address a member holds is refused", async () => {
    const email = uniqueEmail("held");
    const r = await register(email);
    await confirmEmail(t.app, r.body.user.id);
    const again = await register(email.toUpperCase());
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("EMAIL_TAKEN");
  });

  it("signing up while a guest keeps that guest", async () => {
    const g = await signInGuest(t.app);
    const res = await register(uniqueEmail("asguest"), g.cookie);
    expect(res.status).toBe(201);
    expect(res.body.user.id).toBe(g.id);
  });

  it("resend: from the sign-in page with the password, limited per hour", async () => {
    const email = uniqueEmail("resend");
    const r = await register(email);
    const resend = (password = PASSWORD) =>
      client(t.app).post("/api/v2/auth/confirm-email/resend").send({ email, password });
    expect((await resend("wrong password!")).body.error.code).toBe("INVALID_CREDENTIALS");
    expect((await resend()).status).toBe(202);
    const third = await resend();
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe("RESEND_LIMIT");
    expect(await sends(r.body.user.id)).toBe(2);
  });

  it("an existing unconfirmed member keeps working, sees it, and can confirm", async () => {
    const email = uniqueEmail("legacy");
    const { rows } = await ownerDb().query(
      `INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`, [email]);
    const id = rows[0].id as string;
    const token = signLink(TEST_LINK_SECRET, "confirm-account", `${id}:none`, 3600);
    expect((await client(t.app).post("/api/v2/auth/confirm-email").send({ token })).body.error.code).toBe("LINK_INVALID");
    // A session for the legacy member (password hashes in fixtures aren't bcrypt): resend from the banner.
    const g = await signInGuest(t.app);
    await ownerDb().query(`DELETE FROM users WHERE id = $1`, [id]);
    const up = await client(t.app).post("/api/v2/auth/upgrade").set("Cookie", g.cookie).send({ email, password: PASSWORD });
    expect(up.status).toBe(200);
    await ownerDb().query(
      `UPDATE users SET email = pending_email, pending_email = NULL, is_guest = false, guest_expires_at = NULL WHERE id = $1`, [g.id]);
    const li = await login(email);
    expect(li.status).toBe(200);
    expect(li.body.user).toMatchObject({ emailConfirmed: false, isGuest: false });
    const rs = await client(t.app).post("/api/v2/auth/confirm-email/resend").set("Cookie", sessionCookies(li)).send({});
    expect(rs.status).toBe(202);
    const ok = await confirmEmail(t.app, g.id);
    expect(ok.body.user).toMatchObject({ id: g.id, emailConfirmed: true });
  });
});
