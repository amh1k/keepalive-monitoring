import { metrics } from "@opentelemetry/api";
import { AggregationTemporality, MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { afterAll, beforeEach, expect, it } from "vitest";
import { createRedis, createSubscriber } from "../../src/lib/redis.js";
import { BACKOFF_MS, LEASE_MS, MAX_ATTEMPTS } from "../../src/notifier/backoff.js";
import { Notifier, redisNudges } from "../../src/notifier/loop.js";
import { createNotifierMetrics, type NotifierMetrics } from "../../src/notifier/metrics.js";
import type { OutboxStore } from "../../src/notifier/store.js";
import type { Sender } from "../../src/notifier/types.js";
import { closeOwnerDb, ownerDb, silentLog } from "./helpers.js";
import {
  addRow, clearDue, closeNotifierDb, dropWorlds, expireLease, fakeSender, makeChannel, makeWorld, newStore,
  notifierDb, outbox, registry, resolve,
} from "./notifier-helpers.js";
import { describeDb, env } from "./setup.js";

const noMetrics: NotifierMetrics = { finished() {} };
const notifier = (store: OutboxStore, sender: Sender, m: NotifierMetrics = noMetrics) =>
  new Notifier({ store, senders: registry(sender), resolve, metrics: m, log: silentLog });

const events = async (incidentId: string, kind: string) =>
  (await ownerDb().query("SELECT * FROM incident_events WHERE incident_id = $1 AND kind = $2", [incidentId, kind])).rows;
const deliveries = async (key: string) =>
  (await ownerDb().query("SELECT * FROM alert_deliveries WHERE idempotency_key = $1 ORDER BY id", [key])).rows;

class TestReader extends MetricReader {
  constructor() {
    super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE });
  }
  protected async onForceFlush() {}
  protected async onShutdown() {}
}

describeDb("notifier", () => {
  beforeEach(clearDue);
  afterAll(async () => {
    await dropWorlds();
    await closeNotifierDb();
    await closeOwnerDb();
  });

  it("two notifiers never claim the same row", async () => {
    const w = await makeWorld();
    const ids = new Set<string>();
    // 15 channels × 2 rows: a claim takes at most 2 rows of one channel (final review I1).
    for (let c = 0; c < 15; c++) {
      const ch = await makeChannel(w);
      for (let i = 0; i < 2; i++) ids.add((await addRow(w, ch, { event: "TEST" })).id);
    }
    const [a, b] = await Promise.all([newStore("A").claim(), newStore("B").claim()]);
    // Which claim wins the race varies (one may lock every candidate); whatever is left goes to the next claim.
    const rest = await newStore("B").claim();
    expect(a.length + b.length + rest.length).toBe(30);
    const all = [...a, ...b, ...rest].map((r) => r.id);
    expect(new Set(all).size).toBe(30);
    for (const id of all) expect(ids.has(id)).toBe(true);
    for (const id of all) {
      const r = await outbox(id);
      expect(r).toMatchObject({ status: "SENDING", attempts: 1 });
      expect(r.claimed_by).toMatch(/^[AB]$/);
      expect(Math.abs(Number(r.due_ms) - LEASE_MS)).toBeLessThan(5_000);
    }
  });

  it("an expired lease is claimed again", async () => {
    const w = await makeWorld();
    const { id } = await addRow(w, await makeChannel(w), { status: "SENDING", attempts: 2 });
    const rows = await newStore().claim();
    expect(rows.map((r) => r.id)).toEqual([id]);
    expect(rows[0]!.attempts).toBe(3);
  });

  it("success records the delivery and the timeline", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const { id, key } = await addRow(w, ch);
    const s = fakeSender();
    expect(await notifier(newStore(), s).runOnce()).toBe(1);
    expect(s.calls).toHaveLength(1);
    const d = await deliveries(key);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ attempt: 1, delivered: true, http_status: 204, latency_ms: 12 });
    const r = await outbox(id);
    expect(r.status).toBe("DELIVERED");
    expect(r.delivered_at).not.toBeNull();
    const ev = await events(w.incidentId, "ALERT_DELIVERED");
    expect(ev).toHaveLength(1);
    expect(ev[0].data).toMatchObject({ channel_id: ch, channel_type: "WEBHOOK", http_status: 204 });
  });

  it("a delivered key is skipped", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const { id, key } = await addRow(w, ch);
    await ownerDb().query(
      "INSERT INTO alert_deliveries (idempotency_key, user_id, channel_id, attempt, delivered) VALUES ($1, $2, $3, 1, true)",
      [key, w.userId, ch],
    );
    const s = fakeSender();
    await notifier(newStore(), s).runOnce();
    expect(s.calls).toHaveLength(0);
    expect((await outbox(id)).status).toBe("DELIVERED");
  });

  it("a warning already delivered is not sent again", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const key = `cert:${w.monitorId}:1799143920:14:${ch}`;
    const first = await addRow(w, ch, { event: "CERT_EXPIRY", key });
    const s = fakeSender();
    await notifier(newStore(), s).runOnce();
    expect(s.calls).toHaveLength(1);
    expect(await outbox(first.id)).toMatchObject({ status: "DELIVERED", incident_id: null, last_error: null });
    expect(await deliveries(key)).toMatchObject([{ outbox_id: first.id, channel_id: ch, attempt: 1, delivered: true }]);

    // Housekeeping deletes delivered outbox rows after 7 days, and the evaluator queues the warning again.
    await ownerDb().query("DELETE FROM outbox WHERE id = $1", [first.id]);
    const again = await addRow(w, ch, { event: "CERT_EXPIRY", key });
    await notifier(newStore(), s).runOnce();
    expect(s.calls).toHaveLength(1);
    const r = await outbox(again.id);
    expect(r).toMatchObject({ status: "DELIVERED", last_error: "skipped: already delivered" });
    expect(r.delivered_at).not.toBeNull();
    expect(await deliveries(key)).toHaveLength(1);

    // The next step of the same certificate is another warning.
    await addRow(w, ch, { event: "CERT_EXPIRY", key: `cert:${w.monitorId}:1799143920:3:${ch}` });
    await notifier(newStore(), s).runOnce();
    expect(s.calls).toHaveLength(2);
  });

  it("a notice is retried, fails and leaves the incident alone", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const { id, key } = await addRow(w, ch, { event: "CERT_EXPIRY" });
    const s = fakeSender(() => ({ kind: "retry", httpStatus: 503, error: "HTTP 503" }));
    await notifier(newStore(), s).runOnce();
    expect(await outbox(id)).toMatchObject({ status: "PENDING", attempts: 1, last_error: "HTTP 503" });

    await ownerDb().query("UPDATE outbox SET attempts = $2 WHERE id = $1", [id, MAX_ATTEMPTS - 1]);
    await expireLease(id);
    await notifier(newStore(), s).runOnce();
    expect(await outbox(id)).toMatchObject({ status: "FAILED", attempts: MAX_ATTEMPTS, last_error: "HTTP 503" });
    expect((await deliveries(key)).map((d) => [d.outbox_id, d.attempt, d.delivered])).toEqual([[id, 1, false], [id, MAX_ATTEMPTS, false]]);

    // As the app's "retry" leaves it.
    await ownerDb().query("UPDATE outbox SET status = 'PENDING', attempts = 0, next_attempt_at = now(), last_error = NULL WHERE id = $1", [id]);
    await notifier(newStore(), fakeSender()).runOnce();
    expect(await outbox(id)).toMatchObject({ status: "DELIVERED", attempts: 1 });
    for (const kind of ["ALERT_DELIVERED", "ALERT_FAILED"]) expect(await events(w.incidentId, kind)).toHaveLength(0);
  });

  it("a stale worker cannot overwrite a newer claim", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const { id, key } = await addRow(w, ch);
    const a = newStore("A");
    const [rowA] = await a.claim();
    await expireLease(id);
    const b = newStore("B");
    const [rowB] = await b.claim();
    expect(await b.finish(rowB!, { kind: "delivered", httpStatus: 200, latencyMs: 5 }, "WEBHOOK")).toBe("applied");
    expect(await a.finish(rowA!, { kind: "retry", httpStatus: 503, error: "HTTP 503" }, "WEBHOOK")).toBe("stale");
    const r = await outbox(id);
    expect(r).toMatchObject({ status: "DELIVERED", claimed_by: "B", attempts: 2 });
    const d = await deliveries(key);
    expect(d.map((x) => [x.attempt, x.delivered])).toEqual([[2, true], [1, false]]);
  });

  it("a crash after sending sends at most twice", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const { id } = await addRow(w, ch);
    const s = fakeSender();
    const dying = newStore("dying");
    dying.finish = async () => {
      throw new Error("process died");
    };
    await notifier(dying, s).runOnce();
    await expireLease(id);
    await notifier(newStore("next"), s).runOnce();
    expect(s.calls).toHaveLength(2);
    expect(s.calls[0]!.idempotencyKey).toBe(s.calls[1]!.idempotencyKey);
    expect((await outbox(id)).status).toBe("DELIVERED");
    const d = await deliveries(s.calls[0]!.idempotencyKey);
    expect(d.filter((x) => x.delivered)).toHaveLength(1);
  });

  it("failures back off, then fail", async () => {
    const w = await makeWorld();
    const { id } = await addRow(w, await makeChannel(w));
    const s = fakeSender(() => ({ kind: "retry", httpStatus: 503, error: "HTTP 503" }));
    const n = notifier(newStore(), s);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await n.runOnce();
      const r = await outbox(id);
      if (attempt < MAX_ATTEMPTS) {
        expect(r.status).toBe("PENDING");
        expect(Math.abs(Number(r.due_ms) - BACKOFF_MS[attempt - 1]!)).toBeLessThan(2_000);
        await expireLease(id);
      } else {
        expect(r.status).toBe("FAILED");
        expect(r.last_error).toBe("HTTP 503");
      }
    }
    expect(s.calls).toHaveLength(MAX_ATTEMPTS);
    expect(await events(w.incidentId, "ALERT_FAILED")).toHaveLength(1);
  });

  it("permanent failures fail at once", async () => {
    const w = await makeWorld();
    const { id } = await addRow(w, await makeChannel(w));
    await notifier(newStore(), fakeSender(() => ({ kind: "failed", httpStatus: 404, error: "HTTP 404" }))).runOnce();
    expect(await outbox(id)).toMatchObject({ status: "FAILED", attempts: 1 });
  });

  it("a poison row ends FAILED", async () => {
    const w = await makeWorld();
    const { id } = await addRow(w, await makeChannel(w), { attempts: 8 });
    const s = fakeSender();
    await notifier(newStore(), s).runOnce();
    expect(s.calls).toHaveLength(0);
    expect(await outbox(id)).toMatchObject({ status: "FAILED", attempts: 9 });
  });

  it("deferral does not use an attempt", async () => {
    const w = await makeWorld();
    const { id, key } = await addRow(w, await makeChannel(w), { attempts: 2 });
    await notifier(newStore(), fakeSender(() => ({ kind: "deferred", delayMs: 3000 }))).runOnce();
    const r = await outbox(id);
    expect(r).toMatchObject({ status: "PENDING", attempts: 2 });
    expect(Math.abs(Number(r.due_ms) - 3000)).toBeLessThan(1000);
    expect(await deliveries(key)).toHaveLength(0);
  });

  it("disabled channels and unverified emails are skipped", async () => {
    const w = await makeWorld();
    const off = await addRow(w, await makeChannel(w, { enabled: false }));
    const email = await makeChannel(w, { type: "EMAIL", verified: false });
    const unverified = await addRow(w, email);
    const verify = await addRow(w, email, {
      event: "TEST", payload: { v: 1, event: "TEST", kind: "verify_email", channelName: "ch", link: "http://localhost:5173/verify-email/x" },
    });
    const s = fakeSender();
    await notifier(newStore(), s).runOnce();
    expect(await outbox(off.id)).toMatchObject({ status: "DELIVERED", last_error: "skipped: channel disabled" });
    expect(await outbox(unverified.id)).toMatchObject({ status: "DELIVERED", last_error: "skipped: email not verified" });
    expect(s.calls.map((c) => c.id)).toEqual([verify.id]);
  });

  it("a DOWN that would land after its RECOVERED is skipped", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const rec = await addRow(w, ch, { event: "RECOVERED", dueIn: "1 day" });
    await ownerDb().query("UPDATE outbox SET status = 'DELIVERED', delivered_at = now() WHERE id = $1", [rec.id]);
    const down = await addRow(w, ch, { event: "DOWN" });
    const s = fakeSender();
    await notifier(newStore(), s).runOnce();
    expect(s.calls).toHaveLength(0);
    expect(await outbox(down.id)).toMatchObject({ status: "DELIVERED", last_error: "skipped: already recovered" });
  });

  it("a late DOWN is dropped too when its RECOVERED was skipped: no message would ever close it", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w, { enabled: false });
    const rec = await addRow(w, ch, { event: "RECOVERED" });
    const s = fakeSender();
    await notifier(newStore(), s).runOnce();
    expect(await outbox(rec.id)).toMatchObject({ status: "DELIVERED", last_error: "skipped: channel disabled" });
    await ownerDb().query("UPDATE notification_channels SET enabled = true WHERE id = $1", [ch]);
    const down = await addRow(w, ch, { event: "DOWN", attempts: 1 });
    await notifier(newStore(), s).runOnce();
    expect(s.calls).toHaveLength(0);
    expect(await outbox(down.id)).toMatchObject({ status: "DELIVERED", last_error: "skipped: already recovered" });
  });

  it("a claim takes at most 2 rows of one channel", async () => {
    const w = await makeWorld();
    const busy = await makeChannel(w);
    const other = await makeChannel(w);
    for (let i = 0; i < 6; i++) await addRow(w, busy, { event: "TEST", dueIn: `-${10 - i} seconds` });
    const o = await addRow(w, other, { event: "TEST" });
    const rows = await newStore().claim();
    expect(rows.filter((r) => r.channelId === busy).length).toBe(2);
    expect(rows.map((r) => r.id)).toContain(o.id);
    // The 4 rows left behind would be claimed by later tests' runOnce.
    await ownerDb().query("DELETE FROM outbox WHERE channel_id = $1", [busy]);
  });

  it("a row whose claim moved on is not renewed", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    await addRow(w, ch, { event: "TEST" });
    const a = newStore("A");
    const [row] = await a.claim();
    expect(await a.renew(row!)).toBe(true);
    await ownerDb().query("UPDATE outbox SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [row!.id]);
    const [again] = await newStore("B").claim();
    expect(again!.id).toBe(row!.id);
    expect(await a.renew(row!)).toBe(false);
  });

  it("one channel's rows go out in order", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    await addRow(w, ch, { event: "DOWN", dueIn: "-2 seconds" });
    await addRow(w, ch, { event: "RECOVERED", dueIn: "-1 second" });
    const log: string[] = [];
    const s = fakeSender(async (row) => {
      log.push(`start ${row.eventType}`);
      if (row.eventType === "DOWN") await new Promise((r) => setTimeout(r, 150));
      log.push(`end ${row.eventType}`);
      return { kind: "delivered", httpStatus: 200, latencyMs: 1 };
    });
    await notifier(newStore(), s).runOnce();
    expect(log).toEqual(["start DOWN", "end DOWN", "start RECOVERED", "end RECOVERED"]);
  });

  it("mails about apps' changes: one an hour, four in a day, and other users don't wait", async () => {
    const [w, other] = [await makeWorld(), await makeWorld()];
    const sent = async (u: string, ago: string) => ownerDb().query(
      `INSERT INTO outbox (idempotency_key, user_id, event_type, payload, status, delivered_at)
       VALUES (gen_random_uuid()::text, $1, 'TEST', '{"kind": "app_changes"}', 'DELIVERED', now() - $2::interval)`, [u, ago]);
    const row = (userId: string, what: string[]) => ({ userId, payload: { changes: [{ what: ["name"] }, { what }] } }) as Parameters<OutboxStore["appChangesWaitMs"]>[0];
    const minutes = async (u: string, ...what: string[]) => Math.round((await newStore().appChangesWaitMs(row(u, what))) / 60_000);
    expect(await minutes(w.userId)).toBe(0);
    await sent(w.userId, "20 minutes");
    expect(await minutes(w.userId)).toBe(40);
    expect(await minutes(other.userId)).toBe(0);
    for (const ago of ["2 hours", "3 hours"]) await sent(w.userId, ago);
    expect(await minutes(w.userId)).toBe(40);
    await sent(w.userId, "5 hours");
    expect(await minutes(w.userId)).toBe(19 * 60);
    expect(await minutes(w.userId, "intervalS")).toBe(19 * 60);
    // A pause or another address waits for the hour only.
    for (const what of ["paused", "target"]) expect(await minutes(w.userId, "intervalS", what)).toBe(40);
  });

  it("a nudge wakes the loop at once", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const redis = createRedis(env.redisUrl!);
    const sub = createSubscriber(env.redisUrl!);
    const stop = new AbortController();
    const s = fakeSender();
    const nudges = redisNudges(sub, stop.signal);
    const running = notifier(newStore(), s).run(stop.signal, { pollMs: 60_000, nudges });
    await new Promise((r) => setTimeout(r, 300)); // first empty pass done, subscribed
    const { id } = await addRow(w, ch, { event: "TEST" });
    const t0 = Date.now();
    await redis.publish("ka:events:outbox", "{}");
    await expect.poll(() => s.calls.length, { timeout: 1000, interval: 10 }).toBe(1);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(s.calls[0]!.id).toBe(id);
    stop.abort();
    await running;
    redis.disconnect();
    sub.disconnect();
  });

  it("the poll finds rows without a nudge", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const stop = new AbortController();
    const s = fakeSender();
    const running = notifier(newStore(), s).run(stop.signal, { pollMs: 1000 });
    await new Promise((r) => setTimeout(r, 100));
    await addRow(w, ch, { event: "TEST" });
    const t0 = Date.now();
    await expect.poll(() => s.calls.length, { timeout: 2000, interval: 20 }).toBe(1);
    expect(Date.now() - t0).toBeLessThan(1500);
    stop.abort();
    await running;
  });

  it("shutdown waits for in-flight sends", async () => {
    const w = await makeWorld();
    const ch = await makeChannel(w);
    const { id } = await addRow(w, ch, { event: "TEST" });
    const stop = new AbortController();
    const s = fakeSender(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return { kind: "delivered", httpStatus: 200, latencyMs: 300 };
    });
    const store = newStore();
    let claims = 0;
    const claim = store.claim.bind(store);
    store.claim = (n) => (claims++, claim(n));
    const running = notifier(store, s).run(stop.signal, { pollMs: 50 });
    await expect.poll(() => s.calls.length, { interval: 5 }).toBe(1);
    stop.abort();
    await running;
    expect((await outbox(id)).status).toBe("DELIVERED");
    const after = claims;
    await new Promise((r) => setTimeout(r, 150));
    expect(claims).toBe(after);
    expect(claims).toBe(1);
  });

  it("metrics", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const store = newStore();
    const m = createNotifierMetrics(provider.getMeter("notifier"), () => store.counts());
    const w = await makeWorld();
    const ok = await makeChannel(w);
    const bad = await makeChannel(w, { type: "SLACK" });
    await addRow(w, ok);
    await addRow(w, bad);
    await ownerDb().query("UPDATE outbox SET created_at = now() - interval '2 seconds' WHERE channel_id = ANY($1::uuid[])", [[ok, bad]]);
    const s = fakeSender((row) =>
      row.channelId === ok ? { kind: "delivered", httpStatus: 200, latencyMs: 1 } : { kind: "failed", httpStatus: 404, error: "HTTP 404" });
    await notifier(store, s, m).runOnce();
    const { resourceMetrics } = await reader.collect();
    const all = resourceMetrics.scopeMetrics.flatMap((x) => x.metrics);
    const hist = all.find((x) => x.descriptor.name === "alert_delivery_ms")!;
    const points = hist.dataPoints.map((p) => ({ a: p.attributes, v: p.value as { count: number; sum: number } }));
    expect(points).toHaveLength(2);
    for (const p of points) {
      expect(p.v.count).toBe(1);
      expect(p.v.sum).toBeGreaterThanOrEqual(1900);
      expect(p.v.sum).toBeLessThan(5000);
    }
    expect(points.map((p) => `${p.a.channel_type}/${p.a.outcome}`).sort()).toEqual(["SLACK/failed", "WEBHOOK/delivered"]);
    const gauge = all.find((x) => x.descriptor.name === "outbox_pending")!;
    expect(gauge.dataPoints.map((p) => p.attributes.status).sort()).toEqual(["FAILED", "PENDING", "SENDING"]);
    await provider.shutdown();
    metrics.disable();
  });

  it("the notifier role has exactly these rights", async () => {
    const db = notifierDb();
    await expect(db.query("SELECT 1 FROM monitors")).rejects.toThrow(/permission denied/);
    await expect(db.query("SELECT summary FROM incidents")).rejects.toThrow(/permission denied/);
    const w = await makeWorld();
    const { id } = await addRow(w, await makeChannel(w));
    const store = newStore();
    const [row] = await store.claim();
    expect(row!.id).toBe(id);
    expect(await store.finish(row!, { kind: "delivered", httpStatus: 200, latencyMs: 3 }, "WEBHOOK")).toBe("applied");
  });
});
