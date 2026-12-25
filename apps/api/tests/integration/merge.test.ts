import { afterAll, beforeAll, expect, it } from "vitest";
import {
  client, closeOwnerDb, confirmationLink, linkToken, makeApp, ownerDb, sessionCookies, signInGuest, signUp, type TestApp,
  uniqueEmail,
} from "./helpers.js";
import { describeDb } from "./setup.js";

const PASSWORD = "correct horse battery";

describeDb("guest into an existing account", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const emailOf = async (id: string) => (await ownerDb().query(`SELECT email FROM users WHERE id = $1`, [id])).rows[0].email as string;
  const addMonitors = async (userId: string, n: number, prefix = "m") => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      ids.push((await ownerDb().query(
        `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', $2, 'https://example.com') RETURNING id`,
        [userId, `${prefix}${i}`])).rows[0].id);
    }
    return ids;
  };
  const own = async (userId: string) =>
    (await ownerDb().query(`SELECT id, name FROM monitors WHERE user_id = $1 AND NOT is_demo AND deleted_at IS NULL ORDER BY name`, [userId])).rows;
  const exists = async (id: string) => (await ownerDb().query(`SELECT 1 FROM users WHERE id = $1`, [id])).rows.length === 1;
  const loginAs = (email: string, cookie: string) =>
    client(t.app).post("/api/v2/auth/login").set("Cookie", cookie).send({ email, password: PASSWORD });

  it("signing in as a guest brings the guest's monitors and history, then the guest goes", async () => {
    const m = await signUp(t.app, "into");
    const g = await signInGuest(t.app);
    const [mon] = await addMonitors(g.id, 1, "guest-");
    await ownerDb().query(`INSERT INTO incidents (monitor_id, user_id, first_failure_at) VALUES ($1, $2, now())`, [mon, g.id]);
    const res = await loginAs(await emailOf(m.id), g.cookie);
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: m.id, pendingMerge: null });
    expect((await own(m.id)).map((r) => r.name)).toEqual(["guest-0"]);
    expect((await ownerDb().query(`SELECT user_id FROM incidents WHERE monitor_id = $1`, [mon])).rows[0].user_id).toBe(m.id);
    expect(await exists(g.id)).toBe(false);
  });

  it("over the limit: sign-in completes and the guest waits for a choice, even across a closed tab", async () => {
    const m = await signUp(t.app, "full");
    await addMonitors(m.id, 19, "acct-");
    const g = await signInGuest(t.app);
    const guestIds = await addMonitors(g.id, 3, "guest-");
    const res = await loginAs(await emailOf(m.id), g.cookie);
    expect(res.status).toBe(200);
    expect(res.body.user.pendingMerge).toMatchObject({ room: 1 });
    expect(res.body.user.pendingMerge.monitors.map((x: { id: string }) => x.id).sort()).toEqual([...guestIds].sort());
    const cookie = sessionCookies(res);

    const later = await client(t.app).get("/api/v2/auth/me").set("Cookie", cookie);
    expect(later.body.user.pendingMerge).toMatchObject({ room: 1 });
    expect(await exists(g.id)).toBe(true);
    const exp = (await ownerDb().query(`SELECT guest_expires_at FROM users WHERE id = $1`, [g.id])).rows[0].guest_expires_at;
    expect(new Date(exp).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);

    const tooMany = await client(t.app).post("/api/v2/auth/merge").set("Cookie", cookie).send({ keep: guestIds.slice(0, 2) });
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.error.code).toBe("MERGE_TOO_MANY");
    const stranger = await client(t.app).post("/api/v2/auth/merge").set("Cookie", cookie).send({ keep: [crypto.randomUUID()] });
    expect(stranger.status).toBe(400);

    const ok = await client(t.app).post("/api/v2/auth/merge").set("Cookie", cookie).send({ keep: [guestIds[1]] });
    expect(ok.status).toBe(200);
    expect(ok.body.user.pendingMerge).toBeNull();
    expect((await own(m.id))).toHaveLength(20);
    expect((await own(m.id)).some((r) => r.id === guestIds[1])).toBe(true);
    expect(await exists(g.id)).toBe(false);
    const again = await client(t.app).post("/api/v2/auth/merge").set("Cookie", cookie).send({ keep: [] });
    expect(again.body.error.code).toBe("NO_PENDING_MERGE");
  });

  it("the room is counted again when the choice is made", async () => {
    const m = await signUp(t.app, "recount");
    await addMonitors(m.id, 18, "acct-");
    const g = await signInGuest(t.app);
    const guestIds = await addMonitors(g.id, 3, "guest-");
    const res = await loginAs(await emailOf(m.id), g.cookie);
    expect(res.body.user.pendingMerge.room).toBe(2);
    await addMonitors(m.id, 1, "late-");
    const r = await client(t.app).post("/api/v2/auth/merge").set("Cookie", sessionCookies(res)).send({ keep: guestIds.slice(0, 2) });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("MERGE_TOO_MANY");
  });

  it("keeping none deletes the guest's monitors", async () => {
    const m = await signUp(t.app, "none");
    await addMonitors(m.id, 20, "acct-");
    const g = await signInGuest(t.app);
    await addMonitors(g.id, 1, "guest-");
    const res = await loginAs(await emailOf(m.id), g.cookie);
    expect(res.body.user.pendingMerge.room).toBe(0);
    const r = await client(t.app).post("/api/v2/auth/merge").set("Cookie", sessionCookies(res)).send({ keep: [] });
    expect(r.status).toBe(200);
    expect(await exists(g.id)).toBe(false);
  });

  it("confirming an account's link from a guest's browser brings that guest along", async () => {
    const email = uniqueEmail("link-from-guest");
    const reg = await client(t.app).post("/api/v2/auth/register").send({ email, password: PASSWORD });
    const g = await signInGuest(t.app);
    await addMonitors(g.id, 1, "carried-");
    const token = linkToken(await confirmationLink(reg.body.user.id));
    const ok = await client(t.app).post("/api/v2/auth/confirm-email").set("Cookie", g.cookie).send({ token });
    expect(ok.status).toBe(200);
    expect((await own(reg.body.user.id)).map((r) => r.name)).toEqual(["carried-0"]);
    expect(await exists(g.id)).toBe(false);
  });
});
