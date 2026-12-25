import { afterAll, beforeAll, expect, it } from "vitest";
import request from "supertest";
import { newPingToken } from "../../src/monitors/heartbeats.js";
import { CLOSED_PORT, client, closeOwnerDb, makeApp, ownerDb, randomIp, type Session, signInGuest, signUp, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

const REGIONS = "/api/v2/regions";

describeDb("request limits", () => {
  let t: TestApp;
  let member: Session;
  beforeAll(async () => {
    t = await makeApp();
    member = await signUp(t.app, "limits");
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  /** Sets a counter as if that many requests had come. */
  const used = (key: string, n: number) => t.deps.redis.set(`ka:rl:${key}`, n, "PX", 900_000);
  const get = async (ip: string, cookie?: string) => {
    const r = client(t.app, ip).get(REGIONS);
    return (await (cookie ? r.set("Cookie", cookie) : r)).status;
  };

  it("a signed-in user has an own limit, whatever the address has used", async () => {
    const ip = randomIp();
    await used(`api:${ip}`, 300);
    await used(`api-user:${member.id}`, 300);
    expect(await get(ip)).toBe(429);
    expect(await get(ip, "ka_at=forged")).toBe(429);
    expect(await get(ip, member.cookie)).toBe(200);
    await used(`api-user:${member.id}`, 1200);
    expect(await get(ip, member.cookie)).toBe(429);
    expect(await get(randomIp(), member.cookie)).toBe(429);
    await t.deps.redis.del(`ka:rl:api-user:${member.id}`);
  });

  it("guests share the ceiling of their address", async () => {
    const ip = randomIp();
    const [a, b] = [await signInGuest(t.app, ip), await signInGuest(t.app, ip)];
    await used(`api-guests:${ip}`, 2999);
    expect(await get(ip, a.cookie)).toBe(200);
    expect(await get(ip, b.cookie)).toBe(429);
    expect(await get(ip, member.cookie)).toBe(200);
  });

  it("lets signed-in users through while Redis is down", async () => {
    const down = await makeApp({ REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0` });
    try {
      // The route may need Redis itself; the limit must not be what answers.
      expect((await client(down.app).get(REGIONS).set("Cookie", member.cookie)).status).not.toBe(429);
    } finally {
      await down.close();
    }
  });

  it("100 unknown ping tokens leave one key, and a job behind that address goes on", async () => {
    const add = async () => {
      const { token, hash, prefix } = newPingToken();
      const { rows } = await ownerDb().query(
        `WITH m AS (INSERT INTO monitors (user_id, type, name, regions) VALUES ($1, 'HEARTBEAT', 'seed', '{}') RETURNING id)
         INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s) SELECT id, $2, $3, 3600 FROM m RETURNING monitor_id`,
        [member.id, hash, prefix]);
      return { token, id: rows[0].monitor_id as string };
    };
    const job = await add();
    const gone = await add();
    await ownerDb().query("UPDATE monitors SET deleted_at = now() WHERE id = $1", [gone.id]);
    const ip = randomIp();
    const ping = async (token: string) => (await request(t.app).get(`/hb/${token}`).set("X-Forwarded-For", ip)).status;

    const before = new Set(await t.deps.redis.keys("ka:rl:hb*"));
    expect(await ping(gone.token)).toBe(404);
    for (let i = 1; i < 100; i++) expect(await ping(newPingToken().token), String(i)).toBe(i < 60 ? 404 : 429);
    const added = (await t.deps.redis.keys("ka:rl:hb*")).filter((k) => !before.has(k));
    expect(added).toEqual([`ka:rl:hb-unknown:${ip}`]);

    expect(await ping(job.token)).toBe(200);
    expect(await t.deps.redis.get(`ka:rl:hb-unknown:${ip}`)).toBe("100");
    const { rows } = await ownerDb().query("SELECT last_ping_ok FROM heartbeats WHERE monitor_id = $1", [job.id]);
    expect(rows[0].last_ping_ok).toBe(true);
  }, 30_000);
});
