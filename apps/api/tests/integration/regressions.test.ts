import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { client, closeOwnerDb, makeApp, ownerDb, type Session, signUp, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

describeDb("regressions", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const member = () => signUp(t.app, "reg");
  const list = (s: Session, id: string, query = "") => s.c.get(`/api/v2/monitors/${id}/regressions${query}`).set("Cookie", s.cookie);
  const monitor = async (userId: string): Promise<string> =>
    (await ownerDb().query(
      "INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'Site', 'https://example.com') RETURNING id", [userId])).rows[0].id;
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  /** A slowdown one city found `minutes` ago; it began 10 minutes earlier. */
  const slow = async (userId: string, monitorId: string, region: string, minutes: number, deployId: string | null = null): Promise<string> =>
    (await ownerDb().query(
      `INSERT INTO regressions (monitor_id, user_id, region, changepoint_at, detected_at, before_ms, after_ms, deploy_id)
       VALUES ($1, $2, $3, $4, $5, 180, 420, $6) RETURNING id`,
      [monitorId, userId, region, ago(minutes + 10), ago(minutes), deployId])).rows[0].id;

  it("lists the slowdowns, newest first, with their deploy", async () => {
    const s = await member();
    const m = await monitor(s.id);
    const deployedAt = ago(20);
    const deploy = (await ownerDb().query(
      "INSERT INTO deploys (user_id, service, version, deployed_at) VALUES ($1, 'api', '1.4.2', $2) RETURNING id", [s.id, deployedAt])).rows[0].id;
    const old = await slow(s.id, m, "fra", 90);
    const iad = await slow(s.id, m, "iad", 8, deploy);
    const fra = await slow(s.id, m, "fra", 12, deploy);
    await slow(s.id, await monitor(s.id), "fra", 5); // another monitor's

    const res = await list(s, m);
    expect(res.status).toBe(200);
    const named = { service: "api", version: "1.4.2", deployedAt: deployedAt.toISOString() };
    const row = { beforeMs: 180, afterMs: 420, changepointAt: expect.any(String), detectedAt: expect.any(String) };
    expect(res.body).toEqual({
      regressions: [
        { id: iad, group: fra, region: "iad", ...row, deploy: named },
        { id: fra, group: fra, region: "fra", ...row, deploy: named },
        { id: old, group: old, region: "fra", ...row, deploy: null },
      ],
    });
    const [first] = res.body.regressions;
    expect(Date.parse(first.detectedAt) - Date.parse(first.changepointAt)).toBeGreaterThan(9 * 60_000);
    expect(JSON.stringify(res.body)).not.toContain(s.id);

    // A deleted deploy leaves the slowdown.
    await ownerDb().query("DELETE FROM deploys WHERE id = $1", [deploy]);
    expect((await list(s, m)).body.regressions.map((r: { deploy: unknown }) => r.deploy)).toEqual([null, null, null]);
  });

  it("groups cities by when they noticed it", async () => {
    const s = await member();
    const m = await monitor(s.id); // checked every 60 s, so cities agree within 15 minutes
    const a = await slow(s.id, m, "fra", 60);
    await slow(s.id, m, "iad", 46);
    const b = await slow(s.id, m, "sin", 30); // 16 minutes later
    const c = await slow(s.id, m, "sin", 25); // the same city again
    const { regressions } = (await list(s, m)).body;
    expect(regressions.map((r: { region: string; group: string }) => [r.region, r.group])).toEqual([["sin", c], ["sin", b], ["iad", a], ["fra", a]]);
  });

  it("the range is bounded", async () => {
    const s = await member();
    const m = await monitor(s.id);
    await slow(s.id, m, "fra", 30);
    await slow(s.id, m, "fra", 90);
    await slow(s.id, m, "fra", 25 * 60);
    const n = async (query: string) => (await list(s, m, query)).body.regressions.length;
    expect([await n("?hours=1"), await n("?hours=2"), await n(""), await n("?hours=48")]).toEqual([1, 2, 2, 3]);
    for (const hours of ["0", "-1", "49", "1.5", "day"]) {
      expect((await list(s, m, `?hours=${hours}`)).status, hours).toBe(400);
    }
  });

  it("someone else's, a deleted and an unknown monitor are 404", async () => {
    const [mine, theirs] = [await member(), await member()];
    const m = await monitor(theirs.id);
    await slow(theirs.id, m, "fra", 5);
    const gone = await monitor(mine.id);
    await slow(mine.id, gone, "fra", 5);
    await ownerDb().query("UPDATE monitors SET deleted_at = now() WHERE id = $1", [gone]);
    for (const id of [m, gone, randomUUID(), "not-a-uuid"]) {
      const res = await list(mine, id);
      expect([res.status, res.body.error.code], id).toEqual([404, "NOT_FOUND"]);
    }
    expect((await list(theirs, m)).body.regressions).toHaveLength(1);
    expect((await client(t.app).get(`/api/v2/monitors/${m}/regressions`)).status).toBe(401);
  });
});
