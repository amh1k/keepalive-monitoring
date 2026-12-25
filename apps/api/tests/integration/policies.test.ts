import { afterAll, beforeAll, expect, it } from "vitest";
import { closeOwnerDb, makeApp, ownerDb, type Session, signUp, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

const DISCORD = "https://discord.com/api/webhooks/123456789012/abcDEF-token_xyz";

describeDb("policies", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const channel = async (s: Session, name: string) =>
    (await s.c.post("/api/v2/channels").set("Cookie", s.cookie).send({ type: "DISCORD", name, config: { url: DISCORD } })).body.channel.id as string;
  const monitor = async (userId: string, demo = false) =>
    (await ownerDb().query(
      `INSERT INTO monitors (user_id, type, name, target, is_demo) VALUES ($1, 'HTTP', 'm', 'https://example.com', $2) RETURNING id`,
      [userId, demo],
    )).rows[0].id as string;

  it("policies replace the set", async () => {
    const s = await signUp(t.app, "pol");
    const [a, b] = [await channel(s, "A"), await channel(s, "B")];
    const m = await monitor(s.id);
    const put = (policies: object[]) => s.c.put(`/api/v2/monitors/${m}/policies`).set("Cookie", s.cookie).send({ policies });

    let res = await put([{ channelId: a, events: ["DOWN", "RECOVERED"] }, { channelId: b, events: ["DOWN"] }]);
    expect(res.status).toBe(200);
    expect(res.body.policies).toHaveLength(2);
    res = await put([{ channelId: b, events: ["RECOVERED"] }]);
    expect(res.status).toBe(200);
    expect(res.body.policies).toEqual([{ channelId: b, events: ["RECOVERED"] }]);
    const { rows } = await ownerDb().query("SELECT channel_id, events::text[] AS events FROM notification_policies WHERE monitor_id = $1", [m]);
    expect(rows).toEqual([{ channel_id: b, events: ["RECOVERED"] }]);
    const get = await s.c.get(`/api/v2/monitors/${m}/policies`).set("Cookie", s.cookie);
    expect(get.body.policies).toEqual([{ channelId: b, events: ["RECOVERED"] }]);

    expect((await put([{ channelId: a, events: [] }])).status).toBe(400);
    expect((await put([{ channelId: a, events: ["DOWN"] }, { channelId: a, events: ["RECOVERED"] }])).status).toBe(400);

    const demo = await monitor(s.id, true);
    res = await s.c.put(`/api/v2/monitors/${demo}/policies`).set("Cookie", s.cookie).send({ policies: [] });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("DEMO_MONITOR_READONLY");
  });
});
