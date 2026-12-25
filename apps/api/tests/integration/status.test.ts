import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { freedSlugKey } from "../../src/lib/rediskeys.js";
import {
  client, CLOSED_PORT, closeOwnerDb, makeApp, ownerDb, type Session, signInGuest, signUp, type TestApp,
} from "./helpers.js";
import { describeDb } from "./setup.js";

const BASE = "/api/v2/status-pages";
const STATUS_URL = "https://status.example.org";
const slug = () => `t-${randomUUID().slice(0, 13)}`;

describeDb("status pages", () => {
  let t: TestApp; // with KA_STATUS_URL
  let bare: TestApp; // without it
  let down: TestApp; // without Redis
  beforeAll(async () => {
    t = await makeApp({ KA_STATUS_URL: STATUS_URL });
    bare = await makeApp({ KA_STATUS_URL: "" });
    down = await makeApp({ KA_STATUS_URL: STATUS_URL, REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0` });
  });
  afterAll(async () => {
    await t?.close();
    await bare?.close();
    await down?.close();
    await closeOwnerDb();
  });

  const list = (s: Session) => s.c.get(BASE).set("Cookie", s.cookie);
  const get = (s: Session, id: string) => s.c.get(`${BASE}/${id}`).set("Cookie", s.cookie);
  const create = (s: Session, body: object) => s.c.post(BASE).set("Cookie", s.cookie).send(body);
  const patch = (s: Session, id: string, body: object) => s.c.patch(`${BASE}/${id}`).set("Cookie", s.cookie).send(body);
  const put = (s: Session, id: string, monitors: object[]) =>
    s.c.put(`${BASE}/${id}/monitors`).set("Cookie", s.cookie).send({ monitors });
  const del = (s: Session, id: string) => s.c.delete(`${BASE}/${id}`).set("Cookie", s.cookie);
  /** The same session (one JWT secret) on another app. */
  const on = (other: TestApp, s: Session): Session => ({ ...s, c: client(other.app) });

  const page = async (s: Session, address = slug()): Promise<{ id: string; slug: string }> => {
    const res = await create(s, { title: "Shop", slug: address });
    if (res.status !== 201) throw new Error(`create: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.statusPage;
  };
  const monitor = async (userId: string, name = "private-name", demo = false) =>
    (await ownerDb().query(
      `INSERT INTO monitors (user_id, type, name, target, is_demo) VALUES ($1, 'HTTP', $2, 'https://example.com', $3) RETURNING id`,
      [userId, name, demo],
    )).rows[0].id as string;
  const pageRow = async (id: string) => (await ownerDb().query("SELECT * FROM status_pages WHERE id = $1", [id])).rows[0];
  const listed = async (id: string) =>
    (await ownerDb().query(
      `SELECT monitor_id, display_name, position FROM status_page_monitors WHERE status_page_id = $1 ORDER BY position`, [id])).rows;

  it("creates, edits and deletes a page", async () => {
    const s = await signUp(t.app, "sp");
    const [first, second] = [slug(), slug()];
    const made = await create(s, { title: "  My shop ", slug: first });
    expect(made.status).toBe(201);
    const p = made.body.statusPage;
    expect(p).toEqual({
      id: expect.any(String), slug: first, title: "My shop", published: false, url: `${STATUS_URL}/${first}`,
      updatedAt: expect.any(String), monitors: [],
    });
    expect((await list(s)).body.statusPages).toEqual([p]);
    expect((await get(s, p.id)).body.statusPage).toEqual(p);

    const edited = await patch(s, p.id, { title: "Shop", slug: second, published: true });
    expect(edited.status).toBe(200);
    expect(edited.body.statusPage).toMatchObject({ title: "Shop", slug: second, published: true, url: `${STATUS_URL}/${second}` });
    expect(await pageRow(p.id)).toMatchObject({ title: "Shop", slug: second, published: true, show_urls: false, user_id: s.id });
    const same = await patch(s, p.id, {});
    expect(same.status).toBe(200);
    expect(same.body.statusPage).toEqual(edited.body.statusPage);
    expect((await patch(s, p.id, { published: false })).body.statusPage.published).toBe(false);

    for (const body of [{ title: "" }, { title: "x".repeat(101) }, { title: "a\u0000b" }, { showUrls: true }, { published: "yes" }]) {
      const res = await patch(s, p.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect((await create(s, { title: "No address" })).status).toBe(400);

    expect((await del(s, p.id)).status).toBe(204);
    expect(await pageRow(p.id)).toBeUndefined();
    expect((await get(s, p.id)).status).toBe(404);
    expect((await del(s, p.id)).status).toBe(404);
    expect((await list(s)).body.statusPages).toEqual([]);
  });

  it("guests and the third page are refused", async () => {
    const g = await signInGuest(t.app);
    const refused = await create(g, { title: "Shop", slug: slug() });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("GUEST_NOT_ALLOWED");
    expect((await list(g)).body.statusPages).toEqual([]);

    const s = await signUp(t.app, "sp");
    const made = await Promise.all(Array.from({ length: 5 }, () => create(s, { title: "Shop", slug: slug() })));
    expect(made.map((r) => r.status).sort()).toEqual([201, 201, 409, 409, 409]);
    for (const r of made.filter((r) => r.status === 409)) expect(r.body.error.code).toBe("STATUS_PAGE_LIMIT");
    expect((await list(s)).body.statusPages).toHaveLength(2);
  });

  it("another user's page or monitor is 404", async () => {
    const a = await signUp(t.app, "sp");
    const b = await signUp(t.app, "sp");
    const p = await page(a);
    const [mine, theirs] = [await monitor(a.id), await monitor(b.id)];
    expect((await put(a, p.id, [{ monitorId: mine, displayName: "Website" }])).status).toBe(200);
    const before = await pageRow(p.id);

    const calls = [
      get(b, p.id), patch(b, p.id, { title: "x" }), patch(b, p.id, { published: true }), del(b, p.id),
      put(b, p.id, []), put(b, p.id, [{ monitorId: theirs }]), get(b, "not-a-uuid"), get(b, randomUUID()),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("NOT_FOUND");
    }
    expect((await list(b)).body.statusPages).toEqual([]);

    // One foreign, unknown or deleted monitor refuses the whole list.
    const deleted = await monitor(a.id);
    await ownerDb().query("UPDATE monitors SET deleted_at = now() WHERE id = $1", [deleted]);
    const extra = await monitor(a.id);
    for (const bad of [theirs, randomUUID(), deleted]) {
      const res = await put(a, p.id, [{ monitorId: extra }, { monitorId: bad }]);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("NOT_FOUND");
    }
    // Demo monitors expire and can't be changed, so they can't be shown either.
    const demo = await put(a, p.id, [{ monitorId: await monitor(a.id, "demo", true) }]);
    expect(demo.status).toBe(403);
    expect(demo.body.error.code).toBe("DEMO_MONITOR_READONLY");

    expect(await pageRow(p.id)).toEqual(before);
    expect(await listed(p.id)).toEqual([{ monitor_id: mine, display_name: "Website", position: 0 }]);
  });

  it("reordering keeps positions unique", async () => {
    const s = await signUp(t.app, "sp");
    const p = await page(s);
    const [a, b, c] = [await monitor(s.id, "secret-a"), await monitor(s.id, "secret-b"), await monitor(s.id, "secret-c")];
    let res = await put(s, p.id, [{ monitorId: a }, { monitorId: b, displayName: " Website " }, { monitorId: c }]);
    expect(res.status).toBe(200);
    expect(res.body.statusPage.monitors).toEqual([
      { monitorId: a, displayName: "Service 1", position: 0 },
      { monitorId: b, displayName: "Website", position: 1 },
      { monitorId: c, displayName: "Service 2", position: 2 },
    ]);
    expect(JSON.stringify(res.body)).not.toContain("secret-");

    // Without a name, each keeps the one it has.
    res = await put(s, p.id, [{ monitorId: c }, { monitorId: a }, { monitorId: b }]);
    expect(res.status).toBe(200);
    expect(await listed(p.id)).toEqual([
      { monitor_id: c, display_name: "Service 2", position: 0 },
      { monitor_id: a, display_name: "Service 1", position: 1 },
      { monitor_id: b, display_name: "Website", position: 2 },
    ]);

    // Parallel saves: one of the lists wins as a whole.
    const orders = [[a, b, c], [c, b, a], [b, a, c], [b, c, a]];
    const saves = await Promise.all(orders.map((o) => put(s, p.id, o.map((monitorId) => ({ monitorId })))));
    expect(saves.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const rows = await listed(p.id);
    expect(rows.map((r) => r.position)).toEqual([0, 1, 2]);
    expect(orders).toContainEqual(rows.map((r) => r.monitor_id));

    // A new one takes the lowest free number.
    res = await put(s, p.id, [{ monitorId: a }, { monitorId: b }]);
    const d = await monitor(s.id);
    res = await put(s, p.id, [{ monitorId: d }, { monitorId: a }, { monitorId: b }]);
    expect(res.body.statusPage.monitors.map((m: { displayName: string }) => m.displayName)).toEqual(["Service 2", "Service 1", "Website"]);

    const before = await listed(p.id);
    const invalid = [
      [{ monitorId: a }, { monitorId: a }],
      [{ monitorId: a }, { monitorId: a.toUpperCase() }],
      [{ monitorId: a, displayName: "" }],
      [{ monitorId: a, displayName: "x".repeat(101) }],
      [{ monitorId: "nope" }],
      Array.from({ length: 21 }, () => ({ monitorId: randomUUID() })),
    ];
    for (const monitors of invalid) {
      res = await put(s, p.id, monitors);
      expect(res.status, JSON.stringify(monitors)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect((await s.c.put(`${BASE}/${p.id}/monitors`).set("Cookie", s.cookie).send({})).status).toBe(400);
    expect(await listed(p.id)).toEqual(before);

    res = await put(s, p.id, []);
    expect(res.status).toBe(200);
    expect(await listed(p.id)).toEqual([]);
  });

  it("twenty monitors fit on a page", async () => {
    const s = await signUp(t.app, "sp");
    const p = await page(s);
    const ids = await Promise.all(Array.from({ length: 20 }, () => monitor(s.id)));
    const res = await put(s, p.id, ids.map((monitorId) => ({ monitorId })));
    expect(res.status).toBe(200);
    expect(res.body.statusPage.monitors.map((m: { monitorId: string }) => m.monitorId)).toEqual(ids);
    expect(res.body.statusPage.monitors[19]).toEqual({ monitorId: ids[19], displayName: "Service 20", position: 19 });
  });

  it("reserved, taken and recently freed slugs are refused", async () => {
    const a = await signUp(t.app, "sp");
    const b = await signUp(t.app, "sp");
    for (const bad of ["admin", "status", "ab", "Shop", "-shop", "shop-", "sh_op", "x".repeat(41)]) {
      const res = await create(a, { title: "Shop", slug: bad });
      expect(res.status, bad).toBe(400);
      expect(res.body.error.code, bad).toBe("VALIDATION_FAILED");
    }
    const taken = (res: { status: number; body: { error?: { code: string } } }) => {
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("SLUG_TAKEN");
    };
    const [one, two] = [slug(), slug()];
    const p = await page(a, one);
    const q = await page(b);
    taken(await create(b, { title: "Shop", slug: one }));
    taken(await patch(b, q.id, { title: "Changed", slug: one }));
    expect(await pageRow(q.id)).toMatchObject({ title: "Shop", slug: q.slug });

    // A rename reserves the old address for its owner.
    expect((await patch(a, p.id, { slug: two })).status).toBe(200);
    expect(await t.deps.redis.get(freedSlugKey(one))).toBe(a.id);
    const ttl = await t.deps.redis.ttl(freedSlugKey(one));
    expect(ttl).toBeGreaterThan(30 * 24 * 3600 - 60);
    expect(ttl).toBeLessThanOrEqual(30 * 24 * 3600);
    taken(await create(b, { title: "Shop", slug: one }));
    taken(await patch(b, q.id, { slug: one }));
    expect(await pageRow(q.id)).toMatchObject({ slug: q.slug });
    // A refused rename frees nothing.
    expect(await t.deps.redis.get(freedSlugKey(q.slug))).toBeNull();
    // So does a delete.
    expect((await del(a, p.id)).status).toBe(204);
    expect(await t.deps.redis.get(freedSlugKey(two))).toBe(a.id);
    taken(await create(b, { title: "Shop", slug: two }));
    // The former owner takes both back.
    expect((await create(a, { title: "Shop", slug: one })).status).toBe(201);
    expect((await create(a, { title: "Shop", slug: two })).status).toBe(201);
    // Once the reservation has expired, anyone can have it.
    const free = slug();
    await t.deps.redis.set(freedSlugKey(free), a.id, "EX", 60);
    taken(await patch(b, q.id, { slug: free }));
    await t.deps.redis.del(freedSlugKey(free));
    expect((await patch(b, q.id, { slug: free })).status).toBe(200);
  });

  it("one of several parallel claims of a slug wins", async () => {
    const users = await Promise.all(Array.from({ length: 4 }, () => signUp(t.app, "sp")));
    const wanted = slug();
    const made = await Promise.all(users.map((s) => create(s, { title: "Shop", slug: wanted })));
    expect(made.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    for (const r of made.filter((r) => r.status === 409)) expect(r.body.error.code).toBe("SLUG_TAKEN");

    // Taking an address while its owner deletes the page never works.
    const owner = users[made.findIndex((r) => r.status === 201)]!;
    const others = users.filter((s) => s !== owner);
    const id = made.find((r) => r.status === 201)!.body.statusPage.id;
    const [gone, ...claims] = await Promise.all([del(owner, id), ...others.map((s) => create(s, { title: "Shop", slug: wanted }))]);
    expect(gone.status).toBe(204);
    expect(claims.map((r) => r.status)).toEqual([409, 409, 409]);
  });

  it("two pages can't exchange their slugs", async () => {
    const [a, b] = [await signUp(t.app, "sp"), await signUp(t.app, "sp")];
    const [p, q] = [await page(a), await page(b)];
    const res = await Promise.all([patch(a, p.id, { slug: q.slug }), patch(b, q.id, { slug: p.slug })]);
    expect(res.map((r) => [r.status, r.body.error?.code])).toEqual([[409, "SLUG_TAKEN"], [409, "SLUG_TAKEN"]]);
    expect((await pageRow(p.id)).slug).toBe(p.slug);
    expect((await pageRow(q.id)).slug).toBe(q.slug);
  });

  it("without Redis no address is taken or freed", async () => {
    const s = await signUp(t.app, "sp");
    const p = await page(s);
    const d = on(down, s);
    for (const res of [
      await create(d, { title: "Shop", slug: slug() }),
      await patch(d, p.id, { title: "Changed", slug: slug() }),
      await del(d, p.id),
    ]) {
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("UNAVAILABLE");
    }
    expect((await list(s)).body.statusPages).toHaveLength(1);
    expect(await pageRow(p.id)).toMatchObject({ title: "Shop", slug: p.slug });
    // Changes that keep the address don't need it.
    expect((await patch(d, p.id, { title: "Changed", slug: p.slug, published: true })).status).toBe(200);
    expect((await put(d, p.id, [{ monitorId: await monitor(s.id) }])).status).toBe(200);
  });

  it("publishing needs the status address", async () => {
    const s = await signUp(t.app, "sp");
    const p = await page(s);
    const b = on(bare, s);
    expect((await get(b, p.id)).body.statusPage.url).toBeNull();
    const res = await patch(b, p.id, { title: "Changed", published: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("STATUS_NOT_CONFIGURED");
    expect(await pageRow(p.id)).toMatchObject({ title: "Shop", published: false });
    expect((await patch(b, p.id, { title: "Changed", published: false })).status).toBe(200);
  });

  it("a soft-deleted monitor leaves the page", async () => {
    const s = await signUp(t.app, "sp");
    const p = await page(s);
    const [a, b] = [await monitor(s.id), await monitor(s.id)];
    await put(s, p.id, [{ monitorId: a }, { monitorId: b }]);
    expect((await s.c.delete(`/api/v2/monitors/${a}`).set("Cookie", s.cookie)).status).toBe(204);
    const left = [{ monitorId: b, displayName: "Service 2", position: 0 }];
    expect((await get(s, p.id)).body.statusPage.monitors).toEqual(left);
    expect((await list(s)).body.statusPages[0].monitors).toEqual(left);
    expect((await put(s, p.id, [{ monitorId: a }, { monitorId: b }])).status).toBe(404);
    expect((await put(s, p.id, [{ monitorId: b }])).status).toBe(200);
  });

  it("no answer may be stored", async () => {
    const s = await signUp(t.app, "sp");
    const made = await create(s, { title: "Shop", slug: slug() });
    const id = made.body.statusPage.id;
    const answers = [
      made, await list(s), await get(s, id), await patch(s, id, { title: "x" }), await put(s, id, []),
      await get(s, randomUUID()), await create(s, {}), await s.c.get(BASE), await del(s, id),
    ];
    expect(answers.map((r) => r.status)).toEqual([201, 200, 200, 200, 200, 404, 400, 401, 204]);
    for (const r of answers) expect(r.headers["cache-control"]).toBe("no-store");
  });
});
