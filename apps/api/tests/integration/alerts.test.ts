import { Redis } from "ioredis";
import { afterAll, beforeAll, expect, it } from "vitest";
import { OUTBOX_EVENTS } from "../../src/lib/rediskeys.js";
import { closeOwnerDb, makeApp, ownerDb, type Session, signUp, type TestApp } from "./helpers.js";
import { describeDb, env } from "./setup.js";

const DISCORD = "https://discord.com/api/webhooks/123456789012/abcDEF-token_xyz";

describeDb("alerts", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const channel = async (s: Session) =>
    (await s.c.post("/api/v2/channels").set("Cookie", s.cookie).send({ type: "DISCORD", name: "D", config: { url: DISCORD } })).body.channel.id as string;
  const outboxRow = async (s: Session, ch: string, status: string, attempts: number) =>
    (await ownerDb().query(
      `INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload, status, attempts, last_error, delivered_at, next_attempt_at)
       VALUES ('test:' || gen_random_uuid(), $1, $2, 'TEST', '{}', $3::outbox_status, $4, 'boom', CASE WHEN $3::outbox_status = 'DELIVERED' THEN now() END, now() + interval '1 hour')
       RETURNING id`, [s.id, ch, status, attempts],
    )).rows[0].id as string;

  it("send test queues and nudges", async () => {
    const s = await signUp(t.app, "al");
    const ch = await channel(s);
    const sub = new Redis(env.redisUrl!);
    const got: string[] = [];
    await sub.subscribe(OUTBOX_EVENTS);
    sub.on("message", (_c, m) => got.push(m));
    try {
      // Other test files publish on the same channel: count only the nudges in this request's trace.
      const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
      const res = await s.c.post(`/api/v2/channels/${ch}/test`).set("Cookie", s.cookie)
        .set("traceparent", `00-${traceId}-00f067aa0ba902b7-01`);
      expect(res.status).toBe(202);
      const { rows: [r] } = await ownerDb().query("SELECT * FROM outbox WHERE id = $1", [res.body.alertId]);
      expect(r).toMatchObject({ status: "PENDING", event_type: "TEST", user_id: s.id, channel_id: ch });
      expect(r.idempotency_key).toMatch(/^test:[0-9a-f-]{36}$/);
      expect(r.payload).toEqual({ v: 1, event: "TEST", kind: "test", channelName: "D" });
      await new Promise((ok) => setTimeout(ok, 200));
      expect(got.filter((m) => m.includes(traceId))).toHaveLength(1);
      const alert = await s.c.get(`/api/v2/alerts/${res.body.alertId}`).set("Cookie", s.cookie);
      expect(alert.body.alert).toMatchObject({ id: res.body.alertId, channelId: ch, event: "TEST", status: "PENDING" });
    } finally {
      sub.disconnect();
    }
    for (let i = 0; i < 4; i++) expect((await s.c.post(`/api/v2/channels/${ch}/test`).set("Cookie", s.cookie)).status).toBe(202);
    const sixth = await s.c.post(`/api/v2/channels/${ch}/test`).set("Cookie", s.cookie);
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe("RATE_LIMITED");
  });

  it("retry resets a failed alert", async () => {
    const s = await signUp(t.app, "al");
    const other = await signUp(t.app, "al");
    const ch = await channel(s);
    const failed = await outboxRow(s, ch, "FAILED", 8);
    const res = await s.c.post(`/api/v2/alerts/${failed}/retry`).set("Cookie", s.cookie);
    expect(res.status).toBe(200);
    expect(res.body.alert).toMatchObject({ status: "PENDING", attempts: 0, lastError: null });
    const { rows: [r] } = await ownerDb().query("SELECT status, attempts, last_error, next_attempt_at <= now() AS due FROM outbox WHERE id = $1", [failed]);
    expect(r).toEqual({ status: "PENDING", attempts: 0, last_error: null, due: true });

    const delivered = await outboxRow(s, ch, "DELIVERED", 1);
    const again = await s.c.post(`/api/v2/alerts/${delivered}/retry`).set("Cookie", s.cookie);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("NOT_FAILED");

    const mine = await outboxRow(s, ch, "FAILED", 8);
    expect((await other.c.post(`/api/v2/alerts/${mine}/retry`).set("Cookie", other.cookie)).status).toBe(404);
    expect((await other.c.get(`/api/v2/alerts/${mine}`).set("Cookie", other.cookie)).status).toBe(404);
  });

  it("an alert that was never sent is SKIPPED, not DELIVERED", async () => {
    const s = await signUp(t.app, "al");
    const ch = await channel(s);
    const get = async (note: string) => {
      const id = await outboxRow(s, ch, "DELIVERED", 1);
      await ownerDb().query("UPDATE outbox SET last_error = $2 WHERE id = $1", [id, note]);
      return { id, alert: (await s.c.get(`/api/v2/alerts/${id}`).set("Cookie", s.cookie)).body.alert };
    };
    const off = await get("skipped: channel disabled");
    expect(off.alert).toMatchObject({ status: "SKIPPED", skipReason: "channel disabled", lastError: null, deliveredAt: null });
    const again = await s.c.post(`/api/v2/alerts/${off.id}/retry`).set("Cookie", s.cookie);
    expect(again.status).toBe(409);
    // Its first send went through: only the second one was skipped.
    const before = await get("skipped: already delivered");
    expect(before.alert).toMatchObject({ status: "DELIVERED", skipReason: null, lastError: null });
    expect(before.alert.deliveredAt).not.toBeNull();
  });

  it("deliveries are newest first and scoped", async () => {
    const s = await signUp(t.app, "al");
    const other = await signUp(t.app, "al");
    const ch = await channel(s);
    const och = await channel(other);
    for (const [user, c, ago] of [[s.id, ch, 3], [s.id, ch, 1], [s.id, ch, 2], [other.id, och, 0]] as const) {
      await ownerDb().query(
        `INSERT INTO alert_deliveries (idempotency_key, user_id, channel_id, attempt, delivered, at)
         VALUES ('k', $1, $2, 1, false, now() - make_interval(mins => $3))`, [user, c, ago]);
    }
    const res = await s.c.get(`/api/v2/channels/${ch}/deliveries?limit=50`).set("Cookie", s.cookie);
    expect(res.status).toBe(200);
    const at = res.body.deliveries.map((d: { at: string }) => Date.parse(d.at));
    expect(at).toHaveLength(3);
    expect([...at].sort((a, b) => b - a)).toEqual(at);
  });

  it("a failed certificate warning is shown, retried and in the delivery log", async () => {
    const s = await signUp(t.app, "al");
    const ch = await channel(s);
    const { rows: [{ id }] } = await ownerDb().query(
      `INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload, status, attempts, last_error, next_attempt_at)
       VALUES ('cert:' || gen_random_uuid(), $1, $2, 'CERT_EXPIRY', '{}', 'FAILED', 8, 'HTTP 404', now() + interval '1 hour') RETURNING id`,
      [s.id, ch]);
    await ownerDb().query(
      `INSERT INTO alert_deliveries (outbox_id, idempotency_key, user_id, channel_id, attempt, delivered, http_status, error)
       SELECT id, idempotency_key, user_id, channel_id, 8, false, 404, 'HTTP 404' FROM outbox WHERE id = $1`, [id]);

    const get = await s.c.get(`/api/v2/alerts/${id}`).set("Cookie", s.cookie);
    expect(get.status).toBe(200);
    expect(get.body.alert).toMatchObject({ id, channelId: ch, event: "CERT_EXPIRY", status: "FAILED", lastError: "HTTP 404" });
    const log = await s.c.get(`/api/v2/channels/${ch}/deliveries`).set("Cookie", s.cookie);
    expect(log.body.deliveries).toMatchObject([{ outboxId: id, attempt: 8, delivered: false, httpStatus: 404, error: "HTTP 404" }]);
    const retried = await s.c.post(`/api/v2/alerts/${id}/retry`).set("Cookie", s.cookie);
    expect(retried.status).toBe(200);
    expect(retried.body.alert).toMatchObject({ event: "CERT_EXPIRY", status: "PENDING", attempts: 0, lastError: null });
  });
});
