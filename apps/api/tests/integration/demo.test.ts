import { fromJsonString } from "@bufbuild/protobuf";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { MonitorEvent_Op, MonitorEventSchema, type MonitorEvent } from "../../src/gen/keepalive/v1/events_pb.js";
import { chaosGapKey, chaosHourKey, chaosKey, fastLaneKey } from "../../src/lib/rediskeys.js";
import { adoptGuest } from "../../src/auth/merge.js";
import { endDemo, sweepEndedDemos } from "../../src/demo/service.js";
import { MONITOR_EVENTS_CHANNEL } from "../../src/monitors/events.js";
import { TokenBucket } from "../../src/notifier/limiter.js";
import { Notifier } from "../../src/notifier/loop.js";
import { discordSender } from "../../src/notifier/senders/discord.js";
import { confirmEmail,
  CLOSED_PORT, closeOwnerDb, makeApp, ownerDb, type Session, signInGuest, signUp, silentLog, type TestApp, uniqueEmail,
} from "./helpers.js";
import { clearDue, closeNotifierDb, fixture, newStore, registry } from "./notifier-helpers.js";
import { describeDb, env } from "./setup.js";

const DEMO = {
  KA_DEMO_TARGET_URL: "http://chaos.test", KA_DEMO_EXPIRED_URL: "https://chaos.test:8443", KA_MAX_DEMO_SESSIONS: "100000",
  KA_DEMO_SESSIONS_PER_IP: "100000",
};

describeDb("demo", () => {
  let t: TestApp;
  let redis: Redis;
  let sub: Redis;
  const events: MonitorEvent[] = [];
  beforeAll(async () => {
    t = await makeApp(DEMO);
    redis = new Redis(env.redisUrl!);
    sub = new Redis(env.redisUrl!);
    await sub.subscribe(MONITOR_EVENTS_CHANNEL);
    sub.on("message", (_c, m) => events.push(fromJsonString(MonitorEventSchema, m)));
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    sub?.disconnect();
    redis?.disconnect();
    await t?.close();
    await closeNotifierDb();
    await closeOwnerDb();
  });

  const settle = () => new Promise((ok) => setTimeout(ok, 150));
  const sessionOf = async (userId: string) =>
    (await ownerDb().query("SELECT id FROM chaos_sessions WHERE user_id = $1", [userId])).rows[0]?.id as string;
  const demoMonitors = async (userId: string) =>
    (await ownerDb().query(
      "SELECT id, name, target, interval_s, is_demo, config_version, deleted_at FROM monitors WHERE user_id = $1 AND is_demo ORDER BY interval_s, name",
      [userId])).rows;
  const truth = async (sid: string) =>
    (await ownerDb().query("SELECT mode FROM chaos_truth WHERE session_id = $1 ORDER BY at", [sid])).rows.map((r) => r.mode);
  const click = (s: Session, mode: string) => s.c.post("/api/v2/demo/chaos").set("Cookie", s.cookie).send({ mode });
  const guestWithDemo = async () => {
    const g = await signInGuest(t.app);
    const sid = await sessionOf(g.id);
    expect(sid).toBeTruthy();
    return { g, sid };
  };

  it("a guest gets a demo set", async () => {
    events.length = 0;
    const { g, sid } = await guestWithDemo();
    const ms = await demoMonitors(g.id);
    expect(ms.map((m) => [m.target, m.interval_s])).toEqual(expect.arrayContaining([
      [`http://chaos.test/t/${sid}`, 60], [`http://chaos.test/sleepy/${sid}`, 120], ["https://www.cloudflare.com/", 60],
    ]));
    expect(ms).toHaveLength(3);
    const feeds = (await ownerDb().query("SELECT id FROM notification_channels WHERE user_id = $1 AND is_demo_feed", [g.id])).rows;
    expect(feeds).toHaveLength(1);
    const chaos = ms.find((m) => m.target.includes("/t/"))!;
    const pol = (await ownerDb().query(
      "SELECT monitor_id, channel_id, events::text[] AS events FROM notification_policies WHERE user_id = $1", [g.id])).rows;
    expect(pol).toEqual([{ monitor_id: chaos.id, channel_id: feeds[0].id, events: ["DOWN", "RECOVERED"] }]);
    expect(await truth(sid)).toEqual(["healthy"]);
    await settle();
    const created = events.filter((e) => e.op === MonitorEvent_Op.CREATED && ms.some((m) => m.id === e.monitorId));
    expect(created).toHaveLength(3);
    const res = await g.c.get("/api/v2/demo").set("Cookie", g.cookie);
    expect(res.status).toBe(200);
    expect(res.body.demo).toMatchObject({ sessionId: sid, mode: "healthy", monitors: { chaos: chaos.id }, incident: null, feed: [] });
  });

  it("guest monitors get no policy", async () => {
    const { g } = await guestWithDemo();
    const res = await g.c.post("/api/v2/monitors").set("Cookie", g.cookie).send({ type: "HTTP", name: "Mine", target: "https://93.184.215.14/" });
    expect(res.status).toBe(201);
    const { rows } = await ownerDb().query("SELECT 1 FROM notification_policies WHERE monitor_id = $1", [res.body.monitor.id]);
    expect(rows).toHaveLength(0);
  });

  it("demo monitors don't use the guest's quota", async () => {
    const { g } = await guestWithDemo();
    for (let i = 0; i < 3; i++) {
      const res = await g.c.post("/api/v2/monitors").set("Cookie", g.cookie).send({ type: "HTTP", name: `M${i}`, target: "https://93.184.215.14/" });
      expect(res.status).toBe(201);
    }
    const res = await g.c.post("/api/v2/monitors").set("Cookie", g.cookie).send({ type: "HTTP", name: "M4", target: "https://93.184.215.14/" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("LIMIT_REACHED");
  });

  it("demo sessions are capped", async () => {
    // Only this test's sessions count: expire every other open one first, then allow exactly one.
    await ownerDb().query("UPDATE chaos_sessions SET expires_at = now() WHERE expires_at > now()");
    const capped = await makeApp({ ...DEMO, KA_MAX_DEMO_SESSIONS: "1" });
    try {
      const a = await signInGuest(capped.app);
      const b = await signInGuest(capped.app);
      expect(await sessionOf(a.id)).toBeTruthy();
      expect(await sessionOf(b.id)).toBeUndefined();
      expect(await demoMonitors(b.id)).toHaveLength(0);
      const res = await b.c.get("/api/v2/demo").set("Cookie", b.cookie);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("DEMO_BUSY");
      expect((await b.c.get("/api/v2/auth/me").set("Cookie", b.cookie)).status).toBe(200);
    } finally {
      await capped.close();
    }
  });

  it("one address starts at most 3 demos a day", async () => {
    const limited = await makeApp({ ...DEMO, KA_DEMO_SESSIONS_PER_IP: "3" });
    try {
      // Four guests from one address; the test client otherwise gives each request its own.
      const ip = `10.250.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
      const guests = [];
      for (let i = 0; i < 4; i++) guests.push(await signInGuest(limited.app, ip));
      for (const g of guests.slice(0, 3)) expect(await sessionOf(g.id)).toBeTruthy();
      const fourth = guests[3]!;
      expect(await sessionOf(fourth.id)).toBeUndefined();
      const res = await fourth.c.get("/api/v2/demo").set("Cookie", fourth.cookie);
      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe("DEMO_DAILY_LIMIT");
    } finally {
      await limited.close();
    }
  });

  it("an ended session says so, and its demo monitors are removed", async () => {
    const { g, sid } = await guestWithDemo();
    await ownerDb().query("UPDATE chaos_sessions SET expires_at = now() - interval '1 second' WHERE id = $1", [sid]);
    events.length = 0;
    const swept = await sweepEndedDemos(t.deps);
    expect(swept).toBeGreaterThanOrEqual(3);
    const rows = await demoMonitors(g.id);
    expect(rows).toHaveLength(3);
    for (const m of rows) expect(m.deleted_at).not.toBeNull();
    const feed = await ownerDb().query("SELECT 1 FROM notification_channels WHERE user_id = $1 AND is_demo_feed", [g.id]);
    expect(feed.rowCount).toBe(0);
    await settle();
    const deleted = new Set(events.filter((e) => e.op === MonitorEvent_Op.DELETED).map((e) => e.monitorId));
    for (const m of rows) expect(deleted.has(m.id)).toBe(true);
    const res = await g.c.get("/api/v2/demo").set("Cookie", g.cookie);
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe("DEMO_ENDED");
    // A second sweep finds nothing more for this guest.
    await sweepEndedDemos(t.deps);
    expect((await demoMonitors(g.id)).every((m) => m.deleted_at)).toBe(true);
  });

  it("clicks don't stretch a session past its 24 hours", async () => {
    const { g, sid } = await guestWithDemo();
    const before = (await ownerDb().query("SELECT expires_at FROM chaos_sessions WHERE id = $1", [sid])).rows[0].expires_at;
    await ownerDb().query("UPDATE chaos_sessions SET expires_at = expires_at - interval '23 hours' WHERE id = $1", [sid]);
    expect((await click(g, "down_all")).status).toBe(200);
    const after = (await ownerDb().query("SELECT expires_at FROM chaos_sessions WHERE id = $1", [sid])).rows[0].expires_at;
    expect(after.getTime()).toBeLessThan(before.getTime() - 22 * 3600_000);
  });

  it("demo monitors are read-only", async () => {
    const { g } = await guestWithDemo();
    const [m] = await demoMonitors(g.id);
    const calls = [
      g.c.patch(`/api/v2/monitors/${m.id}`).set("Cookie", g.cookie).send({ name: "@everyone" }),
      g.c.post(`/api/v2/monitors/${m.id}/pause`).set("Cookie", g.cookie),
      g.c.post(`/api/v2/monitors/${m.id}/resume`).set("Cookie", g.cookie),
      g.c.delete(`/api/v2/monitors/${m.id}`).set("Cookie", g.cookie),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("DEMO_MONITOR_READONLY");
    }
    const [after] = (await demoMonitors(g.id)).filter((x) => x.id === m.id);
    expect(after).toMatchObject({ name: m.name, deleted_at: null, config_version: m.config_version });
    expect((await g.c.get(`/api/v2/monitors/${m.id}`).set("Cookie", g.cookie)).status).toBe(200);
  });

  it("members have no demo", async () => {
    const s = await signUp(t.app, "demo");
    const res = await s.c.get("/api/v2/demo").set("Cookie", s.cookie);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NO_DEMO_SESSION");
  });

  it("setting a mode", async () => {
    const { g, sid } = await guestWithDemo();
    const chaos = (await demoMonitors(g.id)).find((m) => m.target.includes("/t/"))!;
    events.length = 0;
    const res = await click(g, "down_all");
    expect(res.status).toBe(200);
    expect(await redis.get(chaosKey(sid))).toBe("down_all");
    const ttl = await redis.ttl(chaosKey(sid));
    expect(ttl).toBeGreaterThan(172_700);
    expect(ttl).toBeLessThanOrEqual(172_800);
    expect(await truth(sid)).toEqual(["healthy", "down_all"]);
    await settle();
    const fast = events.filter((e) => e.op === MonitorEvent_Op.FAST_LANE);
    expect(fast).toHaveLength(1);
    expect(fast[0]).toMatchObject({ monitorId: chaos.id, followUps: 3 });
    const { rows: [last] } = await ownerDb().query("SELECT at FROM chaos_truth WHERE session_id = $1 ORDER BY at DESC LIMIT 1", [sid]);
    expect(res.body.demo.mode).toBe("down_all");
    expect(Date.parse(res.body.demo.modeSince)).toBe(last.at.getTime());
  });

  it("clicks are limited to one per 5 s", async () => {
    const { g, sid } = await guestWithDemo();
    expect((await click(g, "down_all")).status).toBe(200);
    const res = await click(g, "healthy");
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("CHAOS_TOO_FAST");
    expect(res.body.error.details.retryAfterMs).toBeGreaterThan(0);
    expect(res.body.error.details.retryAfterMs).toBeLessThanOrEqual(5000);
    expect(await redis.get(chaosKey(sid))).toBe("down_all");
    expect(await truth(sid)).toEqual(["healthy", "down_all"]);
  });

  it("the 31st click in an hour is refused", async () => {
    const { g, sid } = await guestWithDemo();
    // Keep all 31 clicks inside one Unix hour.
    const msLeft = 3_600_000 - (Date.now() % 3_600_000);
    if (msLeft < 60_000) await new Promise((ok) => setTimeout(ok, msLeft + 100));
    for (let i = 0; i < 30; i++) {
      await redis.del(chaosGapKey(sid));
      expect((await click(g, i % 2 ? "healthy" : "down_all")).status).toBe(200);
    }
    await redis.del(chaosGapKey(sid));
    const res = await click(g, "flaky:30");
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("CHAOS_HOURLY_LIMIT");
  }, 60_000);

  it("a guest only ever changes their own session", async () => {
    const a = await guestWithDemo();
    const b = await guestWithDemo();
    const res = await b.g.c.post("/api/v2/demo/chaos").set("Cookie", b.g.cookie).send({ mode: "down_all", sessionId: a.sid });
    expect(res.status).toBe(400);
    expect((await click(b.g, "down_all")).status).toBe(200);
    expect(await redis.get(chaosKey(b.sid))).toBe("down_all");
    expect(await redis.get(chaosKey(a.sid))).toBeNull();
    expect(await truth(a.sid)).toEqual(["healthy"]);
    for (const mode of ["sleepy", "slow:99"]) expect((await click(a.g, mode)).status).toBe(400);
  });

  it("tls_expired swaps the target and back", async () => {
    const { g, sid } = await guestWithDemo();
    const chaos = (await demoMonitors(g.id)).find((m) => m.target.includes("/t/"))!;
    expect((await click(g, "tls_expired")).status).toBe(200);
    let [m] = (await demoMonitors(g.id)).filter((x) => x.id === chaos.id);
    expect(m.target).toBe(`https://chaos.test:8443/t/${sid}`);
    expect(m.config_version).toBeGreaterThan(chaos.config_version);
    await redis.del(chaosGapKey(sid));
    expect((await click(g, "healthy")).status).toBe(200);
    [m] = (await demoMonitors(g.id)).filter((x) => x.id === chaos.id);
    expect(m.target).toBe(`http://chaos.test/t/${sid}`);
  });

  it("fastLane reflects the monthly budget", async () => {
    const { g } = await guestWithDemo();
    const key = fastLaneKey(new Date());
    const old = await redis.get(key);
    try {
      await redis.set(key, "100000");
      expect((await g.c.get("/api/v2/demo").set("Cookie", g.cookie)).body.demo.fastLane).toBe(false);
      await redis.set(key, "99997");
      expect((await g.c.get("/api/v2/demo").set("Cookie", g.cookie)).body.demo.fastLane).toBe(true);
    } finally {
      if (old == null) await redis.del(key);
      else await redis.set(key, old);
    }
  });

  it("Redis down means no change", async () => {
    const { g, sid } = await guestWithDemo();
    const down = await makeApp({ ...DEMO, REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0` });
    try {
      const res = await request(down.app)
        .post("/api/v2/demo/chaos").set("Origin", "http://localhost:5173").set("Cookie", g.cookie).send({ mode: "down_all" });
      expect(res.status).toBe(503);
      expect(await truth(sid)).toEqual(["healthy"]);
    } finally {
      await down.close();
    }
  });

  it("a failed database write restores the mode", async () => {
    const { g, sid } = await guestWithDemo();
    expect((await click(g, "down_all")).status).toBe(200);
    await redis.del(chaosGapKey(sid));
    vi.spyOn(t.deps.prisma, "$transaction").mockRejectedValueOnce(new Error("forced"));
    const res = await click(g, "healthy");
    expect(res.status).toBe(503);
    expect(await redis.get(chaosKey(sid))).toBe("down_all");
    expect(await truth(sid)).toEqual(["healthy", "down_all"]);
  });

  it("the demo state", async () => {
    const { g, sid } = await guestWithDemo();
    const chaos = (await demoMonitors(g.id)).find((m) => m.target.includes("/t/"))!;
    const feed = (await ownerDb().query("SELECT id FROM notification_channels WHERE user_id = $1 AND is_demo_feed", [g.id])).rows[0].id;
    expect((await click(g, "down_all")).status).toBe(200);
    for (const [ago, verdict] of [[20, "UP"], [0, "DOWN"]] as const) {
      await ownerDb().query(
        `INSERT INTO rounds (monitor_id, scheduled_at, expected_regions, quorum, deadline_at, verdict, closed_at, close_reason, reporting, failures)
         VALUES ($1, date_trunc('second', now()) - make_interval(secs => $2), '{fra,iad,sin}', 2, now(), $3::verdict, now(),
                 'ALL_REPORTED', 3, CASE WHEN $3::verdict = 'UP' THEN 0 ELSE 3 END)`,
        [chaos.id, ago, verdict]);
      for (const region of ["fra", "iad", "sin"]) {
        await ownerDb().query(
          `INSERT INTO check_results (monitor_id, scheduled_at, region, source, probe_id, started_at, received_at, ok, error_class, total_ms)
           VALUES ($1, date_trunc('second', now()) - make_interval(secs => $2), $3, 'PROBE', 'test', now(), now(), $4, $5, 120)`,
          [chaos.id, ago, region, verdict === "UP", verdict === "UP" ? null : "HTTP_5XX"]);
      }
    }
    const { rows: [inc] } = await ownerDb().query(
      `INSERT INTO incidents (monitor_id, user_id, first_failure_at, summary) VALUES ($1, $2, now() - interval '20 seconds', 'All regions get 5xx') RETURNING id`,
      [chaos.id, g.id]);
    for (const [ev, ago] of [["DOWN", 10], ["RECOVERED", 0]] as const) {
      await ownerDb().query(
        `INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, created_at)
         VALUES ($1, $2, $3, $4, $5::notify_event, $6, now() - make_interval(secs => $7))`,
        [`inc:${inc.id}:${ev}:0:${feed}`, g.id, feed, inc.id, ev, { summary: `sum ${ev}` }, ago]);
    }
    const res = await g.c.get("/api/v2/demo").set("Cookie", g.cookie);
    expect(res.status).toBe(200);
    const d = res.body.demo;
    expect(d.sessionId).toBe(sid);
    expect(d.rounds.map((r: { verdict: string }) => r.verdict)).toEqual(["DOWN", "UP"]);
    expect(d.rounds[0].regions.fra).toEqual({ ok: false, errorClass: "HTTP_5XX", totalMs: 120 });
    expect(Object.keys(d.rounds[1].regions).sort()).toEqual(["fra", "iad", "sin"]);
    expect(d.incident).toMatchObject({ id: inc.id, status: "OPEN", summary: "All regions get 5xx" });
    expect(d.feed.map((f: { event: string; summary: string }) => [f.event, f.summary])).toEqual([["RECOVERED", "sum RECOVERED"], ["DOWN", "sum DOWN"]]);
    expect(d.feed[0]).toMatchObject({ status: "PENDING", skipReason: null, deliveredAt: null });
    expect(d.limits.clicksLeftThisHour).toBe(29);
    expect(d.limits.nextClickAt).not.toBeNull();
    expect(await redis.exists(chaosHourKey(sid, new Date()))).toBe(1);
  });

  it("with the demo's Discord channel off, the notifier sends nothing and the feed says SKIPPED", async () => {
    await clearDue();
    const { g } = await guestWithDemo();
    const chaos = (await demoMonitors(g.id)).find((m) => m.target.includes("/t/"))!;
    const feed = (await ownerDb().query("SELECT id FROM notification_channels WHERE user_id = $1 AND is_demo_feed", [g.id])).rows[0].id;
    const { rows: [inc] } = await ownerDb().query(
      "INSERT INTO incidents (monitor_id, user_id, first_failure_at) VALUES ($1, $2, now()) RETURNING id", [chaos.id, g.id]);
    await ownerDb().query(
      `INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload)
       VALUES ($1, $2, $3, $4, 'DOWN', $5)`,
      [`inc:${inc.id}:DOWN:0:${feed}`, g.id, feed, inc.id, { ...fixture("alert_payload_down.json"), incidentId: inc.id }]);
    const discord = discordSender(
      { webUrl: "http://localhost:5173", linkSecret: "x".repeat(32), lookup: () => { throw new Error("nothing may be sent"); }, now: () => new Date() },
      { url: null, host: null, bucket: new TokenBucket(1, 1000) });
    const notifier = new Notifier({
      store: newStore(), senders: registry(discord), metrics: { finished: () => { throw new Error("a skip is not a delivery"); } },
      resolve: (c) => ({ ...c, config: { demo: true }, signingSecret: undefined }), log: silentLog,
    });
    expect(await notifier.runOnce()).toBe(1);
    const d = (await g.c.get("/api/v2/demo").set("Cookie", g.cookie)).body.demo;
    expect(d.feed).toHaveLength(1);
    expect(d.feed[0]).toMatchObject({ event: "DOWN", status: "SKIPPED", skipReason: "demo feed off", deliveredAt: null });
    const page = (await g.c.get(`/api/v2/incidents/${inc.id}`).set("Cookie", g.cookie)).body.incident;
    expect(page.alerts[0]).toMatchObject({ status: "SKIPPED", skipReason: "demo feed off", deliveredAt: null });
    expect(page.timeline.map((e: { kind: string }) => e.kind)).not.toContain("ALERT_DELIVERED");
  });

  it("upgrade ends the demo", async () => {
    const { g, sid } = await guestWithDemo();
    await click(g, "down_all");
    const own = await g.c.post("/api/v2/monitors").set("Cookie", g.cookie).send({ type: "HTTP", name: "Mine", target: "https://93.184.215.14/" });
    expect(own.status).toBe(201);
    const demo = await demoMonitors(g.id);
    events.length = 0;
    const res = await g.c.post("/api/v2/auth/upgrade").set("Cookie", g.cookie).send({ email: uniqueEmail("up"), password: "correct horse battery" });
    expect(res.status).toBe(200);
    // The demo ends when the guest becomes a member: at the confirmation link's click.
    expect((await confirmEmail(t.app, g.id)).status).toBe(200);
    expect((await demoMonitors(g.id)).every((m) => m.deleted_at !== null)).toBe(true);
    await settle();
    const deleted = events.filter((e) => e.op === MonitorEvent_Op.DELETED).map((e) => e.monitorId).sort();
    expect(deleted).toEqual(demo.map((m) => m.id).sort());
    expect((await ownerDb().query("SELECT 1 FROM notification_channels WHERE user_id = $1 AND is_demo_feed", [g.id])).rows).toHaveLength(0);
    expect((await ownerDb().query("SELECT expires_at <= now() AS over FROM chaos_sessions WHERE id = $1", [sid])).rows[0].over).toBe(true);
    expect(await redis.get(chaosKey(sid))).toBeNull();
    const { rows } = await ownerDb().query("SELECT deleted_at FROM monitors WHERE id = $1", [own.body.monitor.id]);
    expect(rows[0].deleted_at).toBeNull();
  });

  const deployClick = (s: Session, body: object = {}) =>
    s.c.post("/api/v2/demo/chaos").set("Cookie", s.cookie).send({ mode: "slow:1500", deploy: true, ...body });
  const deploysOf = async (userId: string) =>
    (await ownerDb().query("SELECT service, version, source::text AS source, url, deployed_at FROM deploys WHERE user_id = $1 ORDER BY deployed_at", [userId])).rows;
  const realDeploy = (userId: string) =>
    ownerDb().query("INSERT INTO deploys (user_id, service, version) VALUES ($1, 'demo-shop', '9.9.9')", [userId]);

  it("a demo deploy counts as one click", async () => {
    const { g, sid } = await guestWithDemo();
    const chaos = (await demoMonitors(g.id)).find((m) => m.target.includes("/t/"))!;
    const links = (await ownerDb().query(
      "SELECT l.monitor_id, l.service FROM monitor_deploy_links l JOIN monitors m ON m.id = l.monitor_id WHERE m.user_id = $1", [g.id])).rows;
    expect(links).toEqual([{ monitor_id: chaos.id, service: "demo-shop" }]);

    const res = await deployClick(g);
    expect(res.status).toBe(200);
    expect(res.body.demo.limits.clicksLeftThisHour).toBe(29);
    expect(await truth(sid)).toEqual(["healthy", "slow:1500"]);
    expect(await redis.get(chaosKey(sid))).toBe("slow:1500");
    const rows = await deploysOf(g.id);
    expect(rows).toMatchObject([{ service: "demo-shop", version: "1.1.0", source: "DEMO", url: null }]);
    expect(res.body.demo.deploy).toEqual({ service: "demo-shop", version: "1.1.0", deployedAt: res.body.demo.modeSince });
    expect(Date.parse(res.body.demo.modeSince)).toBe(rows[0].deployed_at.getTime());

    const listed = await g.c.get(`/api/v2/deploys?hours=1&monitorId=${chaos.id}`).set("Cookie", g.cookie);
    expect(listed.body.deploys).toMatchObject([{ service: "demo-shop", version: "1.1.0", source: "DEMO" }]);

    // Too soon: nothing is added.
    expect((await deployClick(g)).status).toBe(429);
    expect(await deploysOf(g.id)).toHaveLength(1);
    // The next one is another version, and a mode without a deploy has none.
    await redis.del(chaosGapKey(sid));
    expect((await deployClick(g)).body.demo.deploy.version).toBe("1.2.0");
    await redis.del(chaosGapKey(sid));
    expect((await click(g, "slow:1500")).body.demo.deploy).toBeNull();
    expect(await deploysOf(g.id)).toHaveLength(2);
  });

  it("a demo deploy only comes with the slow mode", async () => {
    const { g, sid } = await guestWithDemo();
    for (const body of [{ mode: "down_all" }, { deploy: "yes" }, { service: "api" }]) {
      expect((await deployClick(g, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await truth(sid)).toEqual(["healthy"]);
    expect(await deploysOf(g.id)).toEqual([]);
  });

  it("a demo without a link gets one with its first deploy", async () => {
    const { g } = await guestWithDemo();
    const chaos = (await demoMonitors(g.id)).find((m) => m.target.includes("/t/"))!;
    await ownerDb().query("DELETE FROM monitor_deploy_links WHERE monitor_id = $1", [chaos.id]);
    expect((await deployClick(g)).status).toBe(200);
    const listed = await g.c.get(`/api/v2/deploys?monitorId=${chaos.id}`).set("Cookie", g.cookie);
    expect(listed.body.deploys).toHaveLength(1);
  });

  it("says how many normal checks ran, and which slowdown was found since the click", async () => {
    const { g, sid } = await guestWithDemo();
    const chaos = (await demoMonitors(g.id)).find((m) => m.target.includes("/t/"))!;
    await ownerDb().query("UPDATE chaos_sessions SET created_at = now() - interval '1 hour' WHERE id = $1", [sid]);
    const check = (region: string, minutesAgo: number, ms: number, late = false) =>
      ownerDb().query(
        `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, total_ms, late)
         SELECT at, $1, $2, 'PROBE', 'p', at, at, true, $4, $5 FROM (SELECT now() - make_interval(mins => $3::int) AS at) t`,
        [chaos.id, region, minutesAgo, ms, late]);
    const detection = async () => (await g.c.get("/api/v2/demo").set("Cookie", g.cookie)).body.demo.detection;
    const none = { normalChecks: 0, slowSeen: false, foundBefore: false, slowdown: null };
    expect(await detection()).toEqual(none);
    for (const m of [50, 49, 48]) for (const r of ["fra", "iad"]) await check(r, m, 90);
    await check("iad", 47, 90, true); // late: the evaluator doesn't learn from it
    expect(await detection()).toEqual({ ...none, normalChecks: 3 });
    for (const m of [46, 45, 44]) for (const r of ["fra", "iad"]) await check(r, m, 90);
    for (const r of ["fra", "iad"]) await check(r, 43, 1590);
    expect(await detection()).toEqual({ ...none, normalChecks: 5, slowSeen: true });

    const click1 = (await deployClick(g)).body.demo;
    const [{ id: deploy }] = (await ownerDb().query("SELECT id FROM deploys WHERE user_id = $1", [g.id])).rows;
    const found = (region: string, at: Date) =>
      ownerDb().query(
        `INSERT INTO regressions (monitor_id, user_id, region, changepoint_at, detected_at, before_ms, after_ms, deploy_id)
         VALUES ($1, $2, $3, $4, $5, 90, 1590, $6)`, [chaos.id, g.id, region, new Date(at.getTime() - 60_000), at, deploy]);
    const at = new Date(Date.parse(click1.modeSince) + 1);
    await found("fra", at);
    expect(await detection()).toMatchObject({
      foundBefore: false, slowdown: { detectedAt: at.toISOString(), deploy: { service: "demo-shop", version: "1.1.0" } },
    });
    await redis.del(chaosGapKey(sid));
    expect((await click(g, "healthy")).body.demo.detection).toMatchObject({ foundBefore: true, slowdown: null });
  });

  it("a mode that could not be recorded leaves no deploy", async () => {
    const { g, sid } = await guestWithDemo();
    // The deploy is already inserted when the transaction fails.
    const real = t.deps.prisma.$transaction.bind(t.deps.prisma) as unknown as (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
    vi.spyOn(t.deps.prisma, "$transaction").mockImplementationOnce(((fn: (tx: unknown) => Promise<unknown>) =>
      real(async (tx) => {
        await fn(tx);
        throw new Error("forced");
      })) as never);
    expect((await deployClick(g)).status).toBe(503);
    expect(await deploysOf(g.id)).toEqual([]);
    expect(await truth(sid)).toEqual(["healthy"]);
    expect(await redis.get(chaosKey(sid))).toBeNull();
  });

  it("ending the demo removes its deploys", async () => {
    // Expired: the sweep. The guest beside it, whose demo runs, keeps its own.
    const a = await guestWithDemo();
    const b = await guestWithDemo();
    for (const { g } of [a, b]) {
      expect((await deployClick(g)).status).toBe(200);
      await realDeploy(g.id);
    }
    await ownerDb().query("UPDATE chaos_sessions SET expires_at = now() - interval '1 second' WHERE id = $1", [a.sid]);
    await sweepEndedDemos(t.deps);
    expect((await deploysOf(a.g.id)).map((d) => d.source)).toEqual(["WEBHOOK"]);
    expect((await deploysOf(b.g.id)).map((d) => d.source).sort()).toEqual(["DEMO", "WEBHOOK"]);

    // Ended early, as an upgrade or a merge does.
    await endDemo(t.deps, b.g.id);
    expect((await deploysOf(b.g.id)).map((d) => d.source)).toEqual(["WEBHOOK"]);
    await redis.del(chaosGapKey(b.sid));
    expect((await deployClick(b.g)).status).toBe(404);
    expect(await deploysOf(b.g.id)).toHaveLength(1);
  });

  it("no demo deploy reaches the account a guest signs in to", async () => {
    const member = await signUp(t.app, "demo-merge");
    const { g } = await guestWithDemo();
    const own = await g.c.post("/api/v2/monitors").set("Cookie", g.cookie)
      .send({ type: "HTTP", name: "Mine", target: "https://93.184.215.14/", services: ["demo-shop"] });
    expect(own.status).toBe(201);
    expect((await deployClick(g)).status).toBe(200);
    expect(await adoptGuest(t.deps, g.id, member.id)).toBe("moved");
    expect(await deploysOf(g.id)).toEqual([]);
    expect(await deploysOf(member.id)).toEqual([]);
    const { rows } = await ownerDb().query("SELECT user_id FROM monitors WHERE id = $1", [own.body.monitor.id]);
    expect(rows).toEqual([{ user_id: member.id }]);
  });
});
