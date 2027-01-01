import { afterAll, beforeAll, expect, it } from "vitest";
import { getUptime, listUptime } from "../../src/monitors/uptime.js";
import { loadPublicPage } from "../../src/status/public.js";
import { client, closeOwnerDb, makeApp, ownerDb, type Session, signUp, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

const TODAY = "date_trunc('day', now(), 'UTC')";

describeDb("availability", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const db = () => ownerDb();
  const monitor = async (s: Session, age = "1 year", type = "HTTP"): Promise<string> => (await db().query(
    `INSERT INTO monitors (user_id, type, name, target, regions, created_at)
     SELECT $1, $2::monitor_type, 'Shop', CASE WHEN $2 <> 'HEARTBEAT' THEN 'https://example.com' END,
            CASE WHEN $2 = 'HEARTBEAT' THEN '{}'::text[] ELSE '{fra,iad,sin}' END, now() - $3::interval RETURNING id`, [s.id, type, age])).rows[0].id;
  /** Closed rounds: `n` of them, a minute apart, from a time given in SQL. */
  const rounds = (id: string, at: string, verdict: string, n = 1) => db().query(
    `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, verdict, reporting, failures, closed_at, close_reason)
     SELECT at, $1, '{fra}', 1, at, $2::verdict, 1, CASE WHEN $2 = 'DOWN' THEN 1 ELSE 0 END, at, 'ALL_REPORTED'::round_close_reason
     FROM (SELECT ${at} + i * INTERVAL '1 minute' AS at FROM generate_series(0, $3::int - 1) i) x`, [id, verdict, n]);
  /** Needed after every backdated round: behind the newest refreshed hour, the roll-up shows only what was refreshed. */
  const refresh = () => db().query("CALL refresh_continuous_aggregate('uptime_1h', now() - INTERVAL '92 days', now())");
  const get = (s: Session, path: string) => s.c.get(`/api/v2/monitors${path}`).set("Cookie", s.cookie);

  it("the list, the monitor and the status page give the same numbers", async () => {
    const s = await signUp(t.app, "uptime");
    const id = await monitor(s);
    await rounds(id, `${TODAY} - INTERVAL '3 hours'`, "DEGRADED", 10);
    await rounds(id, `${TODAY} - INTERVAL '3 hours' + INTERVAL '10 minutes'`, "UNKNOWN", 4);
    await rounds(id, `${TODAY} - INTERVAL '29 days'`, "UP", 50);
    await rounds(id, `${TODAY} - INTERVAL '29 days' + INTERVAL '50 minutes'`, "DOWN", 2);
    await rounds(id, `${TODAY} - INTERVAL '29 days' - INTERVAL '1 minute'`, "DOWN"); // the last one before the 30 days
    await rounds(id, `${TODAY} - INTERVAL '89 days'`, "UP", 6);
    await rounds(id, `${TODAY} - INTERVAL '89 days' - INTERVAL '1 minute'`, "DOWN"); // the last one before the 90 days
    await refresh();
    // An open round has no verdict and counts nowhere.
    await db().query(
      "INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at) VALUES (now(), $1, '{fra}', 1, now())", [id]);

    const { uptime } = (await get(s, "/uptime")).body;
    expect(uptime).toEqual({ [id]: { availability: 96.77, passed: 60, failed: 2, unknown: 4, covers: "2 hours" } });
    const periods = (await get(s, `/${id}/uptime`)).body.uptime;
    expect(periods.map((p: { period: string }) => p.period)).toEqual(["24h", "7d", "30d", "90d"]);
    expect(periods[2]).toEqual({ period: "30d", ...uptime[id], incidents: 0, incidentMs: 0 });
    expect(periods[3]).toMatchObject({ availability: 95.65, passed: 66, failed: 3, unknown: 4 });

    const slug = `uptime-${id.slice(0, 8)}`;
    await db().query(
      `WITH p AS (INSERT INTO status_pages (user_id, slug, title, published) VALUES ($1, $2, 'Acme', true) RETURNING id)
       INSERT INTO status_page_monitors (status_page_id, monitor_id, user_id, position, display_name) SELECT id, $3, $1, 0, 'Website' FROM p`, [s.id, slug, id]);
    expect((await loadPublicPage(t.deps, slug))!.services[0]!.availability).toBe(periods[3].availability);
  });

  it("24 hours are exact, not whole hours, and include the rounds of this minute", async () => {
    const s = await signUp(t.app, "uptime");
    const id = await monitor(s);
    await rounds(id, "now() - INTERVAL '24 hours' - INTERVAL '5 seconds'", "DOWN");
    await rounds(id, "now() - INTERVAL '24 hours' + INTERVAL '30 seconds'", "UP");
    await rounds(id, "now() - INTERVAL '1 second'", "DOWN");
    await refresh();
    const [day, week] = await getUptime(t.deps, s.id, id);
    expect(day).toMatchObject({ availability: 50, passed: 1, failed: 1, covers: "2 hours" });
    expect(week).toMatchObject({ passed: 1, failed: 2 });
  });

  it("incidents that overlap a period count, for their time inside it", async () => {
    const s = await signUp(t.app, "uptime");
    const id = await monitor(s);
    const incident = (from: string, to: string | null) => db().query(
      `INSERT INTO incidents (monitor_id, user_id, status, first_failure_at, opened_at, resolved_at)
       VALUES ($1, $2, $3::incident_status, ${from}, ${from}, ${to ?? "NULL"})`, [id, s.id, to ? "RESOLVED" : "OPEN"]);
    await rounds(id, `${TODAY} - INTERVAL '10 days'`, "DOWN", 30);
    await incident(`${TODAY} - INTERVAL '10 days'`, `${TODAY} - INTERVAL '10 days' + INTERVAL '30 minutes'`);
    await incident(`${TODAY} - INTERVAL '100 days'`, `${TODAY} - INTERVAL '99 days'`);
    await rounds(id, "now() - INTERVAL '5 minutes'", "DOWN", 6);
    await refresh();
    await incident("now() - INTERVAL '5 minutes'", null);
    const found = (await getUptime(t.deps, s.id, id)).map((p) => [p.incidents, Math.round(p.incidentMs! / 60_000)]);
    expect(found).toEqual([[1, 5], [1, 5], [2, 35], [2, 35]]);
  });

  it("nobody sees a deleted monitor or another user's, and a chosen set is a limit", async () => {
    const [s, other] = [await signUp(t.app, "uptime"), await signUp(t.app, "uptime")];
    const [a, b, gone] = [await monitor(s), await monitor(s, "1 hour", "HEARTBEAT"), await monitor(s)];
    for (const id of [a, gone]) await rounds(id, "now() - INTERVAL '1 minute'", "UP");
    await refresh();
    await db().query("UPDATE monitors SET deleted_at = now() WHERE id = $1", [gone]);
    const none = { availability: null, passed: 0, failed: 0, unknown: 0, covers: null };
    expect(await listUptime(t.deps, s.id, "all")).toEqual({ [a]: { ...none, availability: 100, passed: 1, covers: "1 hour" }, [b]: none });
    expect(Object.keys(await listUptime(t.deps, s.id, [b]))).toEqual([b]);
    expect(await listUptime(t.deps, other.id, [a])).toEqual({});
    expect((await get(other, "/uptime")).body).toEqual({ uptime: {} });
    expect((await get(other, `/${a}/uptime`)).status).toBe(404);
    expect((await get(s, `/${gone}/uptime`)).status).toBe(404);
    expect((await get(s, "/nothing/uptime")).status).toBe(404);
    expect((await client(t.app).get("/api/v2/monitors/uptime")).status).toBe(401);
  });
});
