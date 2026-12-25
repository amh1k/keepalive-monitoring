import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { LiveUpdateSchema, Verdict } from "../../src/gen/keepalive/v1/events_pb.js";
import { apiMetrics } from "../../src/lib/metrics.js";
import { createRedis } from "../../src/lib/redis.js";
import { LiveHub } from "../../src/live/hub.js";
import { client, closeOwnerDb, makeApp, ownerDb, sessionCookies, type TestApp, uniqueEmail } from "./helpers.js";
import { describeDb, env } from "./setup.js";

type Stream = { status: number; headers: http.IncomingHttpHeaders; text: () => string; ended: Promise<void>; close(): void };

function openStream(base: string, path: string, cookie: string): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = http.get(base + path, { headers: { Cookie: cookie } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => (buf += d));
      const ended = new Promise<void>((r) => res.on("close", () => r()));
      resolve({ status: res.statusCode!, headers: res.headers, text: () => buf, ended, close: () => req.destroy() });
    });
    req.on("error", reject);
  });
}

async function until(cond: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describeDb("live SSE", () => {
  let t: TestApp;
  let server: http.Server;
  let base: string;
  let pub: ReturnType<typeof createRedis>;

  const listen = async (app: TestApp["app"]) => {
    const s = app.listen(0);
    await new Promise<void>((r) => s.once("listening", () => r()));
    return { s, base: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  };

  async function user() {
    const res = await client(t.app).post("/api/v2/auth/register").send({ email: uniqueEmail("live"), password: "correct horse battery" });
    expect(res.status).toBe(201);
    return { id: res.body.user.id as string, cookie: sessionCookies(res) };
  }
  async function monitor(userId: string) {
    const r = await ownerDb().query<{ id: string }>(
      `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'live test', 'https://example.com') RETURNING id`,
      [userId],
    );
    return r.rows[0]!.id;
  }
  const numsub = async (id: string) => Number(((await pub.pubsub("NUMSUB", `ka:live:${id}`)) as [string, number])[1]);

  beforeAll(async () => {
    t = await makeApp();
    ({ s: server, base } = await listen(t.app));
    pub = createRedis(env.redisUrl!);
    await new Promise<void>((r) => (pub.status === "ready" ? r() : pub.once("ready", () => r())));
  });
  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    pub?.disconnect();
    await t?.close();
    await closeOwnerDb();
  });

  it("forwards a published LiveUpdate, only for the requested monitors", async () => {
    const u = await user();
    const [m1, m2] = [await monitor(u.id), await monitor(u.id)];
    const s = await openStream(base, `/api/v2/live?monitors=${m1}`, u.cookie);
    expect(s.status).toBe(200);
    expect(s.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(s.headers["cache-control"]).toBe("no-cache, no-transform");
    expect(s.headers["x-accel-buffering"]).toBe("no");
    await until(async () => (await numsub(m1)) === 1);

    const other = toJsonString(LiveUpdateSchema, create(LiveUpdateSchema, { monitorId: m2, verdict: Verdict.DOWN }));
    await pub.publish(`ka:live:${m2}`, other);
    const json = toJsonString(LiveUpdateSchema, create(LiveUpdateSchema, { monitorId: m1, verdict: Verdict.UP }));
    await pub.publish(`ka:live:${m1}`, json);

    await until(() => s.text().includes("event: live"));
    const events = s.text().split("\n\n").filter((e) => e.startsWith("event: live"));
    expect(events).toEqual([`event: live\ndata: ${json}`]);
    const got = fromJsonString(LiveUpdateSchema, events[0]!.split("data: ")[1]!);
    expect(got.monitorId).toBe(m1);
    expect(got.verdict).toBe(Verdict.UP);
    s.close();
  });

  it("ready is sent only after SUBSCRIBE completed", async () => {
    const u = await user();
    const m = await monitor(u.id);
    const s = await openStream(base, `/api/v2/live?monitors=${m}`, u.cookie);
    await until(() => s.text().includes("event: ready\n"));
    const frames = s.text().split("\n\n");
    expect(frames[0]).toBe("retry: 3000");
    expect(frames[1]).toBe("event: ready\ndata: {}");
    // No sleep: once ready is out, the channel is subscribed.
    const json = toJsonString(LiveUpdateSchema, create(LiveUpdateSchema, { monitorId: m, verdict: Verdict.UP }));
    await pub.publish(`ka:live:${m}`, json);
    await until(() => s.text().includes(`event: live\ndata: ${json}\n\n`));
    s.close();
  });

  it("the stream ends without ready when SUBSCRIBE fails", async () => {
    const u = await user();
    const m = await monitor(u.id);
    const spy = vi.spyOn(LiveHub.prototype, "whenSubscribed").mockRejectedValue(new Error("subscribe failed"));
    const opened = vi.spyOn(apiMetrics, "sseOpened");
    const closed = vi.spyOn(apiMetrics, "sseClosed");
    try {
      const s = await openStream(base, `/api/v2/live?monitors=${m}`, u.cookie);
      await Promise.race([
        s.ended,
        new Promise((_, rej) => setTimeout(() => rej(new Error("stream stayed open")), 3000)),
      ]);
      expect(s.text()).toBe("retry: 3000\n\n");
      // sse_connections is back to 0: opened and closed exactly once each.
      expect(opened).toHaveBeenCalledTimes(1);
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      opened.mockRestore();
      closed.mockRestore();
    }
  });

  it("sends : ping heartbeats", async () => {
    const u = await user();
    const m = await monitor(u.id);
    const s = await openStream(base, `/api/v2/live?monitors=${m}`, u.cookie);
    await until(() => s.text().includes(": ping\n\n"));
    s.close();
  });

  it("unsubscribes after the client disconnects", async () => {
    const u = await user();
    const m = await monitor(u.id);
    const s = await openStream(base, `/api/v2/live?monitors=${m}`, u.cookie);
    await until(async () => (await numsub(m)) === 1);
    s.close();
    await until(async () => (await numsub(m)) === 0);
  });

  it("rejects 51 ids with 400 and another user's monitor with 404", async () => {
    const u = await user();
    const ids = Array.from({ length: 51 }, () => randomUUID()).join(",");
    const many = await client(t.app).get(`/api/v2/live?monitors=${ids}`).set("Cookie", u.cookie);
    expect(many.status).toBe(400);
    const none = await client(t.app).get(`/api/v2/live`).set("Cookie", u.cookie);
    expect(none.status).toBe(400);

    const other = await user();
    const theirs = await monitor(other.id);
    const mine = await monitor(u.id);
    const res = await client(t.app).get(`/api/v2/live?monitors=${mine},${theirs}`).set("Cookie", u.cookie);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
  });

  it("rejects a deleted monitor and an unauthenticated request", async () => {
    const u = await user();
    const m = await monitor(u.id);
    await ownerDb().query(`UPDATE monitors SET deleted_at = now() WHERE id = $1`, [m]);
    expect((await client(t.app).get(`/api/v2/live?monitors=${m}`).set("Cookie", u.cookie)).status).toBe(404);
    expect((await client(t.app).get(`/api/v2/live?monitors=${m}`)).status).toBe(401);
  });

  it("SSE streams close when Redis drops", async () => {
    const t2 = await makeApp();
    const { s: srv, base: b2 } = await listen(t2.app);
    try {
      const u = await user();
      const [m1, m2] = [await monitor(u.id), await monitor(u.id)];
      const a = await openStream(b2, `/api/v2/live?monitors=${m1}`, u.cookie);
      const b = await openStream(b2, `/api/v2/live?monitors=${m1},${m2}`, u.cookie);
      await until(async () => (await numsub(m2)) === 1);
      t2.deps.subscriber.disconnect(); // emits "end"
      await Promise.race([
        Promise.all([a.ended, b.ended]),
        new Promise((_, rej) => setTimeout(() => rej(new Error("streams stayed open")), 3000)),
      ]);
    } finally {
      srv.closeAllConnections();
      srv.close();
      await t2.close();
    }
  });
});
