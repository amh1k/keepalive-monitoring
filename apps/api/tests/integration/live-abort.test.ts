import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { LiveHub } from "../../src/live/hub.js";
import { client, closeOwnerDb, makeApp, ownerDb, sessionCookies, type TestApp, uniqueEmail } from "./helpers.js";
import { describeDb } from "./setup.js";

describeDb("live: client gone before the stream is set up", () => {
  let t: TestApp;
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t?.close(); await closeOwnerDb(); });

  it("leaves no listener, timer or Redis subscription behind", async () => {
    const reg = await client(t.app).post("/api/v2/auth/register").send({ email: uniqueEmail("rv"), password: "correct horse battery" });
    const cookie = sessionCookies(reg);
    const r = await ownerDb().query<{ id: string }>(
      `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'rv', 'https://example.com') RETURNING id`, [reg.body.user.id]);
    const id = r.rows[0]!.id;

    // Same deps, but the tab closes exactly while the ownership query runs (a slow DB).
    let req: http.ClientRequest | undefined;
    const realCount = t.deps.prisma.monitors.count.bind(t.deps.prisma.monitors);
    const monitors = new Proxy(t.deps.prisma.monitors, { get: (o, k) => k === "count"
      ? async (a: any) => { req?.destroy(); await new Promise((res) => setTimeout(res, 300)); return realCount(a); } : (o as any)[k] });
    const prisma = new Proxy(t.deps.prisma, { get: (o, k) => (k === "monitors" ? monitors : (o as any)[k]) });
    // Capture the hub the router creates.
    let hub: LiveHub | undefined;
    const origAdd = LiveHub.prototype.add;
    LiveHub.prototype.add = function (this: LiveHub, ...a: Parameters<LiveHub["add"]>) { hub = this; return origAdd.apply(this, a); };
    const app = createApp({ ...t.deps, prisma: prisma as any }, { heartbeatMs: 50 });
    const s = app.listen(0);
    await new Promise<void>((res) => s.once("listening", () => res()));
    const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

    req = http.get(`${base}/api/v2/live?monitors=${id}`, { headers: { Cookie: cookie } });
    req.on("error", () => {});
    await new Promise((res) => setTimeout(res, 1500));

    const numsub = Number(((await t.deps.redis.pubsub("NUMSUB", `ka:live:${id}`)) as [string, number])[1]);
    LiveHub.prototype.add = origAdd;
    s.closeAllConnections(); s.close();
    expect(hub?.channelCount() ?? 0).toBe(0);
    expect(numsub).toBe(0);
  });
});
