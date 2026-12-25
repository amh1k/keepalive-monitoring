import { createHash } from "node:crypto";
import { fromJsonString } from "@bufbuild/protobuf";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../src/app.js";
import { HeartbeatEventSchema, MonitorEvent_Op, MonitorEventSchema } from "../../src/gen/keepalive/v1/events_pb.js";
import { createLogger } from "../../src/lib/log.js";
import { HEARTBEAT_EVENTS } from "../../src/lib/rediskeys.js";
import { MONITOR_EVENTS_CHANNEL } from "../../src/monitors/events.js";
import { newPingToken } from "../../src/monitors/heartbeats.js";
import {
  CLOSED_PORT, closeOwnerDb, makeApp, ORIGIN, ownerDb, randomIp, type Session, signInGuest, signUp, type TestApp,
} from "./helpers.js";
import { describeDb, env } from "./setup.js";

const API = "https://api.example.test";

describeDb("cron job monitors", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp({ KA_API_URL: API, KA_MAX_MONITORS_TOTAL: "100000000" });
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const member = () => signUp(t.app, "cron");
  const create = (s: Session, body: object = {}) =>
    s.c.post("/api/v2/monitors").set("Cookie", s.cookie).send({ type: "HEARTBEAT", name: "Nightly backup", periodS: 3600, ...body });
  /** Creates one through the API. */
  const cron = async (s: Session): Promise<{ id: string; token: string }> => {
    const res = await create(s);
    if (res.status !== 201) throw new Error(`create: ${res.status} ${JSON.stringify(res.body)}`);
    return { id: res.body.monitor.id, token: res.body.pingUrl.slice(`${API}/hb/`.length) };
  };
  /** Inserts n of them directly, as the owner, and returns their tokens. */
  const seedCrons = async (userId: string, n: number): Promise<string[]> => {
    const tokens: string[] = [];
    for (let i = 0; i < n; i++) {
      const { token, hash, prefix } = newPingToken();
      await ownerDb().query(
        `WITH m AS (INSERT INTO monitors (user_id, type, name, regions) VALUES ($1, 'HEARTBEAT', 'seed', '{}') RETURNING id)
         INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s) SELECT id, $2, $3, 3600 FROM m`,
        [userId, hash, prefix]);
      tokens.push(token);
    }
    return tokens;
  };
  const seedHttp = (userId: string, n: number) =>
    ownerDb().query(
      `INSERT INTO monitors (user_id, type, name, target) SELECT $1, 'HTTP', 'seed', 'https://example.com' FROM generate_series(1, $2)`,
      [userId, n]);
  /** A call as a cron job makes it: no Origin, no cookies. */
  const ping = (path: string, ip = randomIp(), method: "get" | "head" | "post" = "get") =>
    request(t.app)[method](`/hb/${path}`).set("X-Forwarded-For", ip);
  const row = async (id: string) => (await ownerDb().query(`SELECT * FROM heartbeats WHERE monitor_id = $1`, [id])).rows[0];
  const url = (id: string, rest = "") => `/api/v2/monitors/${id}${rest}`;
  const view = async (s: Session, id: string) => (await s.c.get(url(id)).set("Cookie", s.cookie)).body.monitor;

  /** Collects what is published on a channel while fn runs. */
  const listening = async (channel: string, fn: (got: string[]) => Promise<void>) => {
    const sub = new Redis(env.redisUrl!);
    const got: string[] = [];
    sub.on("message", (_ch, msg) => void got.push(msg));
    await sub.subscribe(channel);
    try {
      await fn(got);
    } finally {
      sub.disconnect();
    }
  };

  it("create stores the monitor and its schedule, and announces it", async () => {
    const s = await member();
    await listening(MONITOR_EVENTS_CHANNEL, async (got) => {
      const res = await create(s);
      expect(res.status).toBe(201);
      const m = res.body.monitor;
      expect(m).toMatchObject({
        type: "HEARTBEAT", name: "Nightly backup", target: null, regions: [], quorum: null, failureThreshold: 1,
        recoveryThreshold: 1, tags: [], pausedAt: null, configVersion: 1, state: null, tls: null, latest: [],
      });
      expect(m.heartbeat).toEqual({
        periodS: 3600, cronExpr: null, timezone: "UTC", graceS: 300, tokenPrefix: expect.stringMatching(/^[\w-]{6}$/),
        lastPingAt: null, lastPingOk: null, lastRunMs: null, startedAt: null, nextDueAt: null, scheduleError: null,
      });
      expect(res.body.pingUrl).toMatch(/^https:\/\/api\.example\.test\/hb\/[A-Za-z0-9_-]{22}$/);
      const token = res.body.pingUrl.split("/").pop() as string;
      expect(token.startsWith(m.heartbeat.tokenPrefix)).toBe(true);
      expect((await row(m.id)).token_hash).toEqual(createHash("sha256").update(token).digest());

      const mine = () => got.map((g) => fromJsonString(MonitorEventSchema, g)).filter((e) => e.monitorId === m.id);
      await vi.waitFor(() => expect(mine().map((e) => e.op)).toEqual([MonitorEvent_Op.CREATED]));
      expect(got.join()).not.toContain(token);
    });
    expect((await create(s, { graceS: 0 })).body.monitor.heartbeat.graceS).toBe(0);
    for (const bad of [{ periodS: 59 }, { target: "https://example.com" }, { regions: ["fra"] }]) {
      const res = await create(s, bad);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
  });

  it("without KA_API_URL there are no ping addresses", async () => {
    const s = await member();
    const { id } = await cron(s);
    const app = createApp({ ...t.deps, config: { ...t.deps.config, apiUrl: null } });
    for (const [path, body] of [["/api/v2/monitors", { type: "HEARTBEAT", name: "x", periodS: 60 }], [url(id, "/ping-url"), {}]] as const) {
      const res = await request(app).post(path).set("Origin", ORIGIN).set("X-Forwarded-For", randomIp())
        .set("Cookie", s.cookie).send(body);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("PINGS_NOT_CONFIGURED");
    }
    const { rows } = await ownerDb().query(`SELECT count(*)::int AS n FROM monitors WHERE user_id = $1`, [s.id]);
    expect(rows[0].n).toBe(1);
  });

  it("a ping is stored and nudges the scheduler", async () => {
    const s = await member();
    const { id, token } = await cron(s);
    await listening(HEARTBEAT_EVENTS, async (got) => {
      const mine = () => got.map((g) => fromJsonString(HeartbeatEventSchema, g)).filter((e) => e.monitorId === id);
      let n = 0;
      for (const method of ["get", "head", "post"] as const) {
        await ownerDb().query(`UPDATE heartbeats SET last_ping_at = NULL, last_ping_ok = NULL WHERE monitor_id = $1`, [id]);
        const res = await ping(token, randomIp(), method);
        expect(res.status, method).toBe(200);
        if (method !== "head") expect(res.text).toBe("OK");
        const { rows } = await ownerDb().query(
          `SELECT last_ping_ok, last_ping_at = date_trunc('milliseconds', last_ping_at) AS whole_ms,
                  last_ping_at > now() - interval '1 minute' AS recent FROM heartbeats WHERE monitor_id = $1`, [id]);
        expect(rows[0], method).toEqual({ last_ping_ok: true, whole_ms: true, recent: true });
        n++;
        await vi.waitFor(() => expect(mine()).toHaveLength(n));
      }
      // A start publishes nothing. The ping after it shows that the count is complete.
      expect((await ping(`${token}/start`)).status).toBe(200);
      expect((await ping(token)).status).toBe(200);
      await vi.waitFor(() => expect(mine().length).toBeGreaterThan(n));
      expect(mine()).toHaveLength(n + 1);
      expect(mine()[0]!.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      expect(got.join()).not.toContain(token);
    });
    const m = await view(s, id);
    expect(m.heartbeat).toMatchObject({ lastPingOk: true, lastPingAt: (await row(id)).last_ping_at.toISOString() });
  });

  it("start then ping records the duration once", async () => {
    const s = await member();
    const { id, token } = await cron(s);
    expect((await ping(`${token}/start`)).status).toBe(200);
    expect(await view(s, id)).toMatchObject({ heartbeat: { startedAt: expect.any(String), lastPingAt: null } });
    await ownerDb().query(`UPDATE heartbeats SET last_start_at = now() - interval '90 seconds' WHERE monitor_id = $1`, [id]);
    await ping(token);
    const first = (await view(s, id)).heartbeat;
    expect(first.lastRunMs).toBeGreaterThanOrEqual(90_000);
    expect(first.lastRunMs).toBeLessThan(120_000);
    expect(first.startedAt).toBeNull();
    await ping(token);
    expect((await view(s, id)).heartbeat.lastRunMs).toBeNull();

    // A start older than int4 can hold in ms is no duration, and no error.
    await ownerDb().query(`UPDATE heartbeats SET last_start_at = now() - interval '29 days' WHERE monitor_id = $1`, [id]);
    expect((await ping(token)).status).toBe(200);
    expect((await view(s, id)).heartbeat).toMatchObject({ lastRunMs: null, startedAt: null });
  });

  it("fail is stored as a failed run", async () => {
    const s = await member();
    const { id, token } = await cron(s);
    expect((await ping(`${token}/fail`)).status).toBe(200);
    expect((await view(s, id)).heartbeat.lastPingOk).toBe(false);
    await ping(token);
    expect((await view(s, id)).heartbeat.lastPingOk).toBe(true);
  });

  it("a failure is kept until the evaluator has confirmed it", async () => {
    const { id, token } = await cron(await member());
    const failed = async () => {
      const r = await row(id);
      return { at: r.failed_ping_at as Date | null, runMs: r.failed_run_ms as number | null, last: r.last_ping_at as Date };
    };
    await ownerDb().query(`UPDATE heartbeats SET last_start_at = now() - interval '90 seconds' WHERE monitor_id = $1`, [id]);
    await ping(`${token}/fail`);
    const first = await failed();
    expect(first.at).toBeNull();
    await ping(token);
    const kept = await failed();
    expect(kept.at).toEqual(first.last);
    expect(kept.runMs).toBeGreaterThanOrEqual(90_000);
    await ping(token); // a success replaces a success
    expect(await failed()).toMatchObject({ at: first.last, runMs: kept.runMs });

    // The newest failure wins.
    await ping(`${token}/fail`);
    await ping(`${token}/fail`);
    const second = (await failed()).last;
    await ping(token);
    expect(await failed()).toMatchObject({ at: second, runMs: null });

    // A confirmed one isn't kept.
    await ping(`${token}/fail`);
    await ownerDb().query(`UPDATE heartbeats SET published_ping_at = last_ping_at, processed_ping_at = last_ping_at WHERE monitor_id = $1`, [id]);
    await ping(token);
    expect((await failed()).at).toEqual(second);
  });

  it("each ping is later than the one before", async () => {
    const { id, token } = await cron(await member());
    // The last ping has a later time than now, as after two pings in one millisecond or a clock that was set back.
    const { rows } = await ownerDb().query(
      `UPDATE heartbeats SET last_ping_at = date_trunc('milliseconds', now()) + interval '1 minute', last_ping_ok = false
       WHERE monitor_id = $1 RETURNING last_ping_at`, [id]);
    const before = (rows[0].last_ping_at as Date).getTime();
    await ping(token);
    const r = await row(id);
    expect(r.last_ping_at.getTime()).toBe(before + 1);
    expect(r.failed_ping_at.getTime()).toBe(before);
    await Promise.all(Array.from({ length: 5 }, () => ping(token)));
    expect((await row(id)).last_ping_at.getTime()).toBe(before + 6);
  });

  it("a failure during a pause is not left to publish after resume", async () => {
    const s = await member();
    const { id, token } = await cron(s);
    await s.c.post(url(id, "/pause")).set("Cookie", s.cookie);
    await ping(`${token}/fail`);
    await ping(token);
    expect((await s.c.post(url(id, "/resume")).set("Cookie", s.cookie)).status).toBe(200);
    const r = await row(id);
    expect(r.published_ping_at).toEqual(r.last_ping_at);
    expect(r.failed_ping_at.getTime()).toBeLessThan(r.published_ping_at.getTime());
    expect(r.processed_ping_at).toEqual(r.last_ping_at);
  });

  it("unknown, malformed and deleted tokens are 404", async () => {
    const s = await member();
    const { id, token } = await cron(s);
    expect((await s.c.delete(url(id)).set("Cookie", s.cookie)).status).toBe(204);
    const before = await row(id);
    for (const path of [token, `${token}/start`, `${token}/fail`, newPingToken().token, "nope", `${token}x`]) {
      const res = await ping(path);
      expect([res.status, res.text], path).toEqual([404, "Not found"]);
    }
    expect(await row(id)).toEqual(before);
  });

  it("pings need no Origin and set no cookie", async () => {
    const { token } = await cron(await member());
    const plain = await ping(token, randomIp(), "post").set("Content-Type", "application/json").send('{"not json');
    const browser = await ping(token).set("Origin", ORIGIN).set("Cookie", "ka_at=x");
    for (const res of [plain, browser]) {
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
    }
  });

  it("limits per token and for unknown tokens", async () => {
    const s = await member();
    const { id, token } = await cron(s);
    // Different addresses and actions: the limit belongs to the URL.
    for (let i = 0; i < 60; i++) expect((await ping(i % 2 ? token : `${token}/start`)).status, String(i)).toBe(200);
    const last = (await row(id)).last_ping_at;
    const over = await ping(token);
    expect(over.status).toBe(429);
    expect(over.headers["cache-control"]).toBe("no-store");
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    expect((await row(id)).last_ping_at).toEqual(last);

    const ip = randomIp();
    const tokens = await seedCrons(s.id, 100);
    for (const good of tokens) expect((await ping(good, ip)).status).toBe(200);
    const unknown: string[] = [];
    for (let i = 0; i < 61; i++) {
      unknown.push(newPingToken().token);
      expect((await ping(unknown[i]!, ip)).status, String(i)).toBe(i < 60 ? 404 : 429);
    }
    // Real jobs behind that address go on, and a malformed token never counts.
    expect((await ping(tokens[0]!, ip)).status).toBe(200);
    expect((await ping("nope", ip)).status).toBe(404);

    const keys = await t.deps.redis.keys("ka:rl:hb*");
    expect(keys).toContain(`ka:rl:hb:${createHash("sha256").update(token).digest("hex")}`);
    const all = keys.join("\n");
    for (const secret of [token, ...tokens, ...unknown]) expect(all).not.toContain(secret);
  }, 60_000);

  it("a ping is stored while Redis is down", async () => {
    const { id, token } = await cron(await member());
    const down = await makeApp({ REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0` });
    try {
      const res = await request(down.app).get(`/hb/${token}`);
      expect([res.status, res.text]).toEqual([200, "OK"]);
      expect((await row(id)).last_ping_ok).toBe(true);
    } finally {
      await down.close();
    }
  });

  it("a database error is 503", async () => {
    const { token } = await cron(await member());
    const prisma = { $queryRaw: () => Promise.reject(new Error("canceling statement due to lock timeout")) } as unknown as Deps["prisma"];
    const res = await request(createApp({ ...t.deps, prisma })).get(`/hb/${token}`).set("X-Forwarded-For", randomIp());
    expect(res.status).toBe(503);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.text).not.toContain("lock timeout");
  });

  it("the URL is shown once", async () => {
    const s = await member();
    const lines: string[] = [];
    const app = createApp({ ...t.deps, log: createLogger({}, (l) => void lines.push(l)) });
    const { id, token } = await cron(s);
    await request(app).get(`/hb/${token}/fail`).set("X-Forwarded-For", randomIp());

    for (const r of [
      await s.c.get("/api/v2/monitors").set("Cookie", s.cookie),
      await s.c.get(url(id)).set("Cookie", s.cookie),
      await s.c.patch(url(id)).set("Cookie", s.cookie).send({ name: "Renamed" }),
      await s.c.post(url(id, "/pause")).set("Cookie", s.cookie),
      await s.c.post(url(id, "/resume")).set("Cookie", s.cookie),
    ]) {
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.body)).not.toContain(token);
      expect(JSON.stringify(r.body)).not.toContain("pingUrl");
    }

    const rotated = await s.c.post(url(id, "/ping-url")).set("Cookie", s.cookie);
    expect(rotated.status).toBe(200);
    expect(Object.keys(rotated.body)).toEqual(["pingUrl"]);
    const next = rotated.body.pingUrl.slice(`${API}/hb/`.length) as string;
    expect(next).not.toBe(token);
    expect((await ping(token)).status).toBe(404);
    expect((await ping(next)).status).toBe(200);
    expect((await view(s, id)).heartbeat.tokenPrefix).toBe(next.slice(0, 6));

    await vi.waitFor(() => expect(lines.some((l) => l.includes("/hb/[token]/fail"))).toBe(true));
    expect(lines.join("\n")).not.toContain(token);
  });

  it("only the owner of a cron job monitor can replace its URL", async () => {
    const s = await member();
    const { id, token } = await cron(s);
    const other = await member();
    expect((await other.c.post(url(id, "/ping-url")).set("Cookie", other.cookie)).status).toBe(404);
    expect((await other.c.patch(url(id)).set("Cookie", other.cookie).send({ name: "mine" })).status).toBe(404);
    expect((await ping(token)).status).toBe(200);
    await seedHttp(s.id, 1);
    const http = (await ownerDb().query(`SELECT id FROM monitors WHERE user_id = $1 AND type = 'HTTP'`, [s.id])).rows[0].id;
    const res = await s.c.post(url(http, "/ping-url")).set("Cookie", s.cookie);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("NOT_HEARTBEAT");
    // The schedule belongs to cron jobs only.
    expect((await s.c.patch(url(http)).set("Cookie", s.cookie).send({ periodS: 60 })).status).toBe(400);
  });

  it("guest 1, member 10, inside the total", async () => {
    const g = await signInGuest(t.app);
    const { id } = await cron(g);
    const second = await create(g);
    expect(second.status).toBe(409);
    expect(second.body.error).toEqual({ code: "LIMIT_REACHED", message: "A guest can have at most 1 cron job monitor" });
    // A paused one counts, a deleted one doesn't.
    await g.c.post(url(id, "/pause")).set("Cookie", g.cookie);
    expect((await create(g)).status).toBe(409);
    await g.c.delete(url(id)).set("Cookie", g.cookie);
    expect((await create(g)).status).toBe(201);

    const m = await member();
    await seedCrons(m.id, 8);
    const results = await Promise.all(Array.from({ length: 5 }, () => create(m)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    const over = results.filter((r) => r.status === 409);
    expect(over).toHaveLength(3);
    for (const r of over) {
      expect(r.body.error).toEqual({ code: "LIMIT_REACHED", message: "An account can have at most 10 cron job monitors" });
    }

    const full = await member();
    await seedHttp(full.id, 20);
    const r = await create(full);
    expect(r.status).toBe(409);
    expect(r.body.error).toEqual({ code: "LIMIT_REACHED", message: "An account can have at most 20 monitors" });
  });

  type Armed = { moved: boolean; published: boolean; processed: boolean };
  /** Puts the row in the past, with a ping that isn't published yet. */
  const age = (id: string) =>
    ownerDb().query(
      `UPDATE heartbeats SET armed_at = now() - interval '2 days', last_ping_ok = true,
         last_ping_at = date_trunc('milliseconds', now() - interval '1 hour'),
         published_ping_at = date_trunc('milliseconds', now() - interval '1 day'),
         processed_ping_at = date_trunc('milliseconds', now() - interval '1 day')
       WHERE monitor_id = $1`, [id]);
  const armed = async (id: string): Promise<Armed> =>
    (await ownerDb().query(
      `SELECT armed_at > now() - interval '1 minute' AS moved, published_ping_at = last_ping_at AS published,
              processed_ping_at = last_ping_at AS processed FROM heartbeats WHERE monitor_id = $1`, [id])).rows[0];
  const REARMED: Armed = { moved: true, published: true, processed: true };
  const UNTOUCHED: Armed = { moved: false, published: false, processed: false };

  it("resume and schedule changes re-arm", async () => {
    const s = await member();
    const { id, token } = await cron(s);
    const patch = (body: object) => s.c.patch(url(id)).set("Cookie", s.cookie).send(body);
    const post = (p: string) => s.c.post(url(id, p)).set("Cookie", s.cookie);

    await age(id);
    const named = await patch({ name: "New name", tags: ["prod"] });
    expect(named.body.monitor).toMatchObject({ name: "New name", tags: ["prod"], configVersion: 2 });
    expect(await armed(id)).toEqual(UNTOUCHED);
    // The stored values again, as a form sends them.
    expect((await patch({ name: "Other", periodS: 3600, graceS: 300 })).status).toBe(200);
    expect(await armed(id)).toEqual(UNTOUCHED);

    const period = await patch({ periodS: 7200 });
    expect(period.body.monitor).toMatchObject({
      name: "Other", tags: ["prod"], configVersion: 4, heartbeat: { periodS: 7200, graceS: 300 },
    });
    expect(await armed(id)).toEqual(REARMED);
    await age(id);
    expect((await patch({ graceS: 0 })).body.monitor.heartbeat).toMatchObject({ periodS: 7200, graceS: 0 });
    expect(await armed(id)).toEqual(REARMED);

    // Resuming a monitor that runs keeps its deadline and the ping that waits to be published.
    await age(id);
    expect((await post("/resume")).status).toBe(200);
    expect(await armed(id)).toEqual(UNTOUCHED);

    // Pausing changes nothing. A new schedule while paused re-arms, and the later resume does so again.
    expect((await post("/pause")).status).toBe(200);
    expect(await armed(id)).toEqual(UNTOUCHED);
    expect((await patch({ periodS: 600 })).body.monitor.pausedAt).not.toBeNull();
    expect(await armed(id)).toEqual(REARMED);
    await age(id);
    expect((await ping(`${token}/fail`)).status).toBe(200);
    expect(await armed(id)).toEqual(UNTOUCHED);
    expect((await row(id)).last_ping_ok).toBe(false);
    expect((await post("/resume")).body.monitor.pausedAt).toBeNull();
    expect(await armed(id)).toEqual(REARMED);
  });

  it("creates one with a cron expression", async () => {
    const s = await member();
    const res = await create(s, { periodS: undefined, cronExpr: " 0\t3  * * mon ", timezone: "Europe/Berlin", graceS: 60 });
    expect(res.status).toBe(201);
    expect(res.body.monitor.heartbeat).toMatchObject({
      periodS: null, cronExpr: "0 3 * * mon", timezone: "Europe/Berlin", graceS: 60, nextDueAt: null, scheduleError: null,
    });
    expect(await row(res.body.monitor.id)).toMatchObject({ period_s: null, cron_expr: "0 3 * * mon", timezone: "Europe/Berlin", grace_s: 60 });
    for (const bad of [
      { cronExpr: "0 3 * * *", timezone: "UTC" }, { periodS: undefined }, { periodS: undefined, cronExpr: "@daily", timezone: "UTC" },
      { periodS: undefined, cronExpr: "TZ=UTC 0 3 * * *", timezone: "UTC" }, { periodS: undefined, cronExpr: "0 3 * * *", timezone: "Mars/Olympus" },
    ]) {
      const refused = await create(s, bad);
      expect(refused.status, JSON.stringify(bad)).toBe(400);
      expect(refused.body.error.code).toBe("VALIDATION_FAILED");
    }
  });

  it("a schedule change re-arms and clears the error", async () => {
    const s = await member();
    const { id } = await cron(s);
    const patch = async (body: object) => {
      const res = await s.c.patch(url(id)).set("Cookie", s.cookie).send(body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.monitor.heartbeat;
    };
    /** As the scheduler leaves a row; both columns set, to see both cleared. */
    const answered = async () => {
      await age(id);
      await ownerDb().query(`UPDATE heartbeats SET next_due_at = now(), schedule_error = 'bad' WHERE monitor_id = $1`, [id]);
    };
    const CLEARED = { nextDueAt: null, scheduleError: null };
    const STORED = { nextDueAt: expect.any(String), scheduleError: "bad" };

    await answered();
    expect(await patch({ cronExpr: "0 3 * * 7", timezone: "Europe/Berlin" }))
      .toMatchObject({ periodS: null, cronExpr: "0 3 * * 7", timezone: "Europe/Berlin", graceS: 300, ...CLEARED });
    expect(await armed(id)).toEqual(REARMED);

    // The stored values again, and changes that are not the schedule's.
    await answered();
    for (const same of [
      { cronExpr: " 0 3 * *  7", timezone: "Europe/Berlin", graceS: 300 }, { graceS: 300 }, { name: "Other" },
    ]) {
      expect(await patch(same)).toMatchObject({ cronExpr: "0 3 * * 7", timezone: "Europe/Berlin", ...STORED });
      expect(await armed(id)).toEqual(UNTOUCHED);
    }

    for (const [change, want] of [
      [{ cronExpr: "0 3 * * 0", timezone: "Europe/Berlin" }, { periodS: null, cronExpr: "0 3 * * 0", timezone: "Europe/Berlin", graceS: 300 }],
      [{ cronExpr: "0 3 * * 0", timezone: "UTC" }, { periodS: null, cronExpr: "0 3 * * 0", timezone: "UTC", graceS: 300 }],
      [{ graceS: 60 }, { periodS: null, cronExpr: "0 3 * * 0", timezone: "UTC", graceS: 60 }],
      [{ cronExpr: "0 4 * * *", timezone: "Asia/Tokyo", graceS: 0 }, { periodS: null, cronExpr: "0 4 * * *", timezone: "Asia/Tokyo", graceS: 0 }],
      [{ periodS: 7200 }, { periodS: 7200, cronExpr: null, timezone: "UTC", graceS: 0 }],
      [{ graceS: 300 }, { periodS: 7200, cronExpr: null, timezone: "UTC", graceS: 300 }],
    ] as const) {
      await answered();
      expect(await patch(change), JSON.stringify(change)).toMatchObject({ ...want, ...CLEARED });
      expect(await armed(id), JSON.stringify(change)).toEqual(REARMED);
    }
    await answered();
    expect(await patch({ periodS: 7200 })).toMatchObject(STORED);
    expect(await armed(id)).toEqual(UNTOUCHED);
  });

  it("re-arming before the first ping leaves the ping times empty", async () => {
    const s = await member();
    const { id } = await cron(s);
    await s.c.patch(url(id)).set("Cookie", s.cookie).send({ periodS: 60 });
    expect(await row(id)).toMatchObject({ period_s: 60, last_ping_at: null, published_ping_at: null, processed_ping_at: null });
  });

  it("only the schedule and the name can change", async () => {
    const s = await member();
    const { id } = await cron(s);
    const before = await row(id);
    for (const bad of [
      { target: "https://example.com" }, { target: null }, { regions: ["fra"] }, { regions: [] }, { type: "HTTP" }, { type: "HEARTBEAT" },
      { intervalS: 60 }, { quorum: null }, { name: "x", tlsWarnDays: 7 }, { periodS: 59 }, { graceS: 86401 }, { periodS: null },
      { periodS: 60, cronExpr: "0 3 * * *", timezone: "UTC" }, { cronExpr: "0 3 * * *" }, { timezone: "UTC" }, { cronExpr: "@daily", timezone: "UTC" },
    ]) {
      const res = await s.c.patch(url(id)).set("Cookie", s.cookie).send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect(await row(id)).toEqual(before);
    expect(await view(s, id)).toMatchObject({ name: "Nightly backup", configVersion: 1 });
    expect((await s.c.patch(url(id)).set("Cookie", s.cookie).send({})).body.monitor.configVersion).toBe(1);
  });

  it("services are saved without moving the schedule", async () => {
    const s = await member();
    const res = await create(s, { services: ["worker"] });
    expect(res.body.monitor.services).toEqual(["worker"]);
    const id = res.body.monitor.id as string;
    const before = await row(id);
    const changed = await s.c.patch(url(id)).set("Cookie", s.cookie).send({ services: ["jobs", "api"] });
    expect(changed.status).toBe(200);
    expect(changed.body.monitor).toMatchObject({ services: ["api", "jobs"], configVersion: 1 });
    expect(await row(id)).toEqual(before);
    const renamed = await s.c.patch(url(id)).set("Cookie", s.cookie).send({ name: "Other" });
    expect(renamed.body.monitor).toMatchObject({ name: "Other", services: ["api", "jobs"], configVersion: 2 });
  });

  it("the rounds say why a run failed", async () => {
    const s = await member();
    const { id } = await cron(s);
    const { rows: [{ t0 }] } = await ownerDb().query(`SELECT date_trunc('milliseconds', now()) - interval '1 hour' AS t0`);
    const at = (min: number) => new Date(t0.getTime() + min * 60_000);
    const round = (when: Date, verdict: string, failures: number) => ownerDb().query(
      `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, verdict, reporting, failures, closed_at, close_reason)
       VALUES ($1, $2, '{hb}', 1, $1, $3::verdict, 1, $4, $1, 'ALL_REPORTED')`, [when, id, verdict, failures]);
    const result = (when: Date, monitorId: string, source: string, region: string, error: string | null) => ownerDb().query(
      `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, error_class)
       VALUES ($1, $2, $3, $4::result_source, 'api', $1, $1, $5::text IS NULL, $5)`, [when, monitorId, region, source, error]);
    await round(at(0), "DOWN", 1);
    await result(at(0), id, "HEARTBEAT_MISSED", "hb", "HEARTBEAT_MISSED");
    await round(at(1), "DOWN", 1);
    await result(at(1), id, "HEARTBEAT_PING", "hb", "HEARTBEAT_FAILED");
    await round(at(2), "UP", 0);
    await result(at(2), id, "HEARTBEAT_PING", "hb", null);
    await round(at(3), "DOWN", 1); // its result is gone
    // Neither another region nor another monitor at the same time counts.
    await result(at(3), id, "PROBE", "fra", "TIMEOUT");
    await result(at(3), (await cron(s)).id, "HEARTBEAT_MISSED", "hb", "HEARTBEAT_MISSED");

    const { rounds } = (await s.c.get(url(id, "/rounds")).set("Cookie", s.cookie)).body;
    expect(rounds.map((r: { scheduledAt: string; errorClass: string | null }) => [r.scheduledAt, r.errorClass])).toEqual([
      [at(3).toISOString(), null], [at(2).toISOString(), null],
      [at(1).toISOString(), "HEARTBEAT_FAILED"], [at(0).toISOString(), "HEARTBEAT_MISSED"],
    ]);
  });

  it("the list, history, rounds and checks work without a target", async () => {
    const s = await member();
    const { id } = await cron(s);
    const { rows: [{ at }] } = await ownerDb().query(`SELECT date_trunc('milliseconds', now()) - interval '1 minute' AS at`);
    await ownerDb().query(
      `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, total_ms)
       VALUES ($1, $2, 'hb', 'HEARTBEAT_PING', 'api', $1, $1, true, 1500)`, [at, id]);
    await ownerDb().query(
      `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, verdict, reporting, failures, closed_at, close_reason)
       VALUES ($1, $2, '{hb}', 1, $1, 'UP', 1, 0, $1, 'ALL_REPORTED')`, [at, id]);
    const get = async (p: string) => (await s.c.get(`/api/v2/monitors${p}`).set("Cookie", s.cookie)).body;
    expect((await get("")).monitors).toEqual([
      { id, name: "Nightly backup", type: "HEARTBEAT", target: null, pausedAt: null, state: null },
    ]);
    expect((await get("/history")).history).toEqual({ [id]: [{ scheduledAt: at.toISOString(), verdict: "UP", regions: { hb: true } }] });
    expect((await get(`/${id}/rounds`)).rounds).toMatchObject([{ expectedRegions: ["hb"], quorum: 1, verdict: "UP" }]);
    expect((await get(`/${id}/checks`)).checks).toMatchObject([{ region: "hb", ok: true, totalMs: 1500 }]);
    expect((await get(`/${id}`)).monitor.latest).toMatchObject([{ region: "hb", source: "HEARTBEAT_PING", totalMs: 1500 }]);
  });
});
