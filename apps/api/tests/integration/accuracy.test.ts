import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { loadAccuracy } from "../../src/accuracy/routes.js";
import { CLOSED_PORT, closeOwnerDb, makeApp, ORIGIN, ownerDb, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

const PATH = "/api/v2/accuracy";

describeDb("measured accuracy", () => {
  let t: TestApp;
  const made: string[] = [];
  const db = () => ownerDb();
  /** The totals cover everyone, so nothing of other test files may be left. */
  const clear = async () => {
    await db().query("DELETE FROM accuracy_measurements");
    await db().query("DELETE FROM chaos_truth");
  };
  beforeAll(async () => {
    t = await makeApp();
  });
  beforeEach(clear);
  afterAll(async () => {
    if (t) {
      await clear();
      await db().query("DELETE FROM chaos_sessions WHERE id = ANY ($1::uuid[])", [made]);
      await t.close();
    }
    await closeOwnerDb();
  });

  /** A session with these clicks: seconds ago → mode. It ends `endedAgoS` ago, or in an hour. */
  const session = async (clicks: Record<number, string> = {}, endedAgoS = -3600) => {
    const { rows } = await db().query(
      "INSERT INTO chaos_sessions (created_at, expires_at) VALUES (now() - INTERVAL '60 days', now() - make_interval(secs => $1)) RETURNING id",
      [endedAgoS]);
    const id = rows[0].id as string;
    made.push(id);
    for (const [ago, mode] of Object.entries(clicks)) {
      await db().query("INSERT INTO chaos_truth (session_id, at, mode) VALUES ($1, now() - make_interval(secs => $2), $3)", [id, Number(ago), mode]);
    }
    return id;
  };
  /** A row whose truth is the session's click `mode`, or `agoS` ago without one. */
  const measure = async (kind: string, sid: string, delayMs: number | null, from: { mode: string } | { agoS: number }, measuredAgo = "0 days") => {
    const incident = kind === "MISSED_OUTAGE" || kind === "HELD_BACK" ? null : randomUUID();
    await db().query(
      `INSERT INTO accuracy_measurements (kind, session_id, monitor_id, truth_at, observed_at, incident_id, measured_at)
       SELECT $1::accuracy_kind, $2::uuid, $3::uuid, x.at, x.at + make_interval(secs => $4::float8 / 1000), $5::uuid, now() - $6::interval
       FROM (SELECT coalesce((SELECT min(at) FROM chaos_truth WHERE session_id = $2::uuid AND mode = $7::text),
                             now() - make_interval(secs => $8::float8)) AS at) x`,
      [kind, sid, randomUUID(), delayMs, incident, measuredAgo, "mode" in from ? from.mode : null, "agoS" in from ? from.agoS : 0]);
  };
  /** `n` found outages, spread over `sessions` sessions, found after 1 s, 2 s, … */
  const found = async (n: number, sessions: number) => {
    const ids = Array.from({ length: sessions }, () => randomUUID());
    for (let i = 0; i < n; i++) await measure("DETECTION", ids[i % sessions]!, (i + 1) * 1000, { agoS: 7200 + i });
    return ids;
  };

  it("accuracy hides small samples", async () => {
    expect(await loadAccuracy(t.deps)).toEqual({
      since: null, sessions: 0, enough: false, outages: { found: 0, missed: 0, excluded: 0, medianMs: null, slowestMs: null },
      recovery: { count: 0, medianMs: null }, heldBack: 0, falseAlerts: 0,
    });

    const [one] = await found(19, 5);
    const few = await loadAccuracy(t.deps);
    expect(few).toMatchObject({ sessions: 5, enough: false, outages: { found: 19, missed: 0, medianMs: null, slowestMs: null } });
    // Other kinds are no outages, and their sessions don't count.
    await measure("HELD_BACK", randomUUID(), 60_000, { agoS: 9000 });
    expect(await loadAccuracy(t.deps)).toMatchObject({ sessions: 5, enough: false, heldBack: 1 });
    await measure("MISSED_OUTAGE", one!, null, { agoS: 9000 });
    expect(await loadAccuracy(t.deps)).toMatchObject({
      sessions: 5, enough: true, outages: { found: 19, missed: 1, medianMs: 10_000, slowestMs: 19_000 },
    });

    await clear();
    await found(30, 4);
    expect(await loadAccuracy(t.deps)).toMatchObject({ sessions: 4, enough: false, outages: { found: 30, medianMs: null } });
  });

  it("counts each kind", async () => {
    const [one, two] = await found(20, 5);
    await measure("MISSED_OUTAGE", one!, null, { agoS: 8000 });
    await measure("MISSED_OUTAGE", two!, null, { agoS: 8000 });
    for (const ms of [20_000, 30_000, 90_000]) await measure("RECOVERY", one!, ms, { agoS: 7000 });
    await measure("FALSE_ALERT", two!, 5000, { agoS: 6000 });
    for (let i = 0; i < 4; i++) await measure("HELD_BACK", one!, 600_000, { agoS: 5000 });
    // Older than 90 days: housekeeping hasn't run yet.
    await measure("DETECTION", one!, 999_000, { agoS: 91 * 86_400 }, "91 days");

    const a = await loadAccuracy(t.deps);
    expect(a).toEqual({
      since: expect.any(String), sessions: 5, enough: true,
      // 1 to 20 s: the median is between the 10th and the 11th.
      outages: { found: 20, missed: 2, excluded: 0, medianMs: 10_500, slowestMs: 20_000 },
      recovery: { count: 3, medianMs: 30_000 }, heldBack: 4, falseAlerts: 1,
    });
    expect(Math.abs(Date.parse(a.since!) - (Date.now() - 8000_000))).toBeLessThan(60_000);
  });

  it("counts the outages without a result as excluded", async () => {
    const excluded = async () => (await loadAccuracy(t.deps)).outages.excluded;
    // Not outages at all.
    await session({ 5000: "healthy", 4000: "down_region:fra", 3000: "slow:1500", 2000: "flaky:30", 1000: "healthy" });
    // Still running, or ended a moment ago: its result may still come.
    await session({ 5000: "healthy", 4000: "down_all" });
    await session({ 5000: "healthy", 200: "down_all", 100: "healthy" });
    // Judged.
    const f = await session({ 5000: "healthy", 4000: "down_all", 3900: "healthy" });
    await measure("DETECTION", f, 30_000, { mode: "down_all" });
    const m = await session({ 5000: "healthy", 4000: "tls_expired", 3000: "healthy" });
    await measure("MISSED_OUTAGE", m, null, { mode: "tls_expired" });
    // Two modes in a row are one outage, measured from the first.
    const j = await session({ 5000: "healthy", 4000: "down_all", 3950: "tls_expired", 3900: "healthy" });
    await measure("DETECTION", j, 30_000, { mode: "down_all" });
    // More than 30 days ago.
    await session({ [32 * 86_400]: "down_all", [32 * 86_400 - 60]: "healthy" }, 30 * 86_400 - 3600);
    expect(await excluded()).toBe(0);

    // Ended too soon; the second outage of a session whose first was found.
    await session({ 5000: "healthy", 4000: "down_all", 3900: "healthy" });
    const s = await session({ 5000: "healthy", 4000: "down_all", 3900: "healthy", 3000: "tls_expired", 2950: "healthy" });
    await measure("DETECTION", s, 30_000, { mode: "down_all" });
    await measure("RECOVERY", s, 30_000, { agoS: 3900 });
    // Two in a row without a result are one.
    await session({ 5000: "healthy", 4000: "down_all", 3950: "tls_expired", 3900: "healthy" });
    // Long, and the demo ended during it.
    await session({ 5000: "healthy", 4000: "down_all" }, 1000);
    expect(await excluded()).toBe(4);
  });

  it("contains no session or monitor id", async () => {
    await found(20, 5);
    const res = await request(t.app).get(PATH);
    expect(res.status).toBe(200);
    expect(res.body.outages.found).toBe(20);
    expect(res.text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(Object.keys(res.body).sort()).toEqual(["enough", "falseAlerts", "heldBack", "outages", "recovery", "sessions", "since"]);
    expect(Object.keys(res.body.outages).sort()).toEqual(["excluded", "found", "medianMs", "missed", "slowestMs"]);
    expect(Object.keys(res.body.recovery).sort()).toEqual(["count", "medianMs"]);
  });

  it("is public and cacheable", async () => {
    const own = await makeApp(); // nothing remembered yet
    try {
      const query = vi.spyOn(own.deps.prisma, "$transaction");
      const all = await Promise.all([1, 2, 3, 4].map(() => request(own.app).get(PATH).set("Origin", ORIGIN)));
      for (const res of all) {
        expect(res.status).toBe(200);
        expect(res.headers["cache-control"]).toBe("public, max-age=60");
        expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
        for (const h of ["set-cookie", "x-request-id", "ratelimit", "ratelimit-policy"]) expect(res.headers[h], h).toBeUndefined();
      }
      await found(1, 1);
      expect((await request(own.app).get(PATH)).body.outages.found).toBe(0);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      await own.close();
    }
  });

  it("answers 503 without the database, and doesn't let that be cached", async () => {
    const down = await makeApp({ DATABASE_URL: `postgres://ka_api@127.0.0.1:${CLOSED_PORT}/keepalive` });
    try {
      const res = await request(down.app).get(PATH);
      expect(res.status).toBe(503);
      expect(res.headers["cache-control"]).toBe("no-store");
    } finally {
      await down.close();
    }
  });
});
