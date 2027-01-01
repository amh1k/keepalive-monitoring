// GET /monitors/:id/rounds/:scheduledAt. Rounds are seeded as the evaluator commits them: a round is closed in the
// transaction that opens or resolves its incident, so closed_at and the incident's time are one now().
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { skipNote } from "../../src/alerts/status.js";
import { BEFORE_LIMIT } from "../../src/monitors/round.js";
import { closeOwnerDb, makeApp, ownerDb, type Session, signUp, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

type Verdict = "UP" | "DEGRADED" | "DOWN" | "UNKNOWN";
type Result = {
  region: string; ok?: boolean; source?: string; late?: boolean; unhealthy?: boolean; status?: number; error?: string; detail?: string;
};
type Seed = { at: Date; verdict: Verdict; results?: Result[]; regions?: string[]; opens?: boolean; resolves?: boolean };

describeDb("one round", () => {
  let t: TestApp;
  let s: Session;
  /** A whole minute, 20 minutes ago. */
  const t0 = Math.floor(Date.now() / 60_000) * 60_000 - 20 * 60_000;
  const minute = (n: number) => new Date(t0 + n * 60_000);

  beforeAll(async () => {
    t = await makeApp();
    s = await signUp(t.app, "round");
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const monitor = async (type: "HTTP" | "HEARTBEAT" = "HTTP"): Promise<string> => (await ownerDb().query(
    type === "HTTP"
      ? "INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'Shop', 'https://example.com/') RETURNING id"
      : `INSERT INTO monitors (user_id, type, name, target, regions, failure_threshold, recovery_threshold)
         VALUES ($1, 'HEARTBEAT', 'Backup', NULL, '{}', 1, 1) RETURNING id`,
    [s.id])).rows[0].id;

  const channel = async (name: string): Promise<string> => (await ownerDb().query(
    "INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id) VALUES ($1, 'DISCORD', $2, 'secret-config', 1) RETURNING id",
    [s.id, name])).rows[0].id;

  const addResult = (db: pg.Pool | pg.PoolClient, id: string, at: Date, r: Result) => db.query(
    `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, probe_version, started_at, received_at, ok, status_code,
                                error_class, error_detail, dns_ms, connect_ms, tls_ms, ttfb_ms, total_ms, resolved_ip, late, probe_unhealthy)
     VALUES ($1, $2, $3, $4, 'aws:hidden', 'hidden', $1, $1::timestamptz + interval '1 second', $5, $6, $7, $8, 5, 10, 20, 40, 75,
             '93.184.215.14', $9, $10)`,
    [at, id, r.region, r.source ?? "PROBE", r.ok ?? true, r.status ?? null, r.error ?? null, r.detail ?? null, r.late ?? false,
      r.unhealthy ?? false]);

  /** One commit of the evaluator. Answers the id of the incident it opened. */
  async function commit(id: string, rounds: Seed[], channels: string[] = []): Promise<string | undefined> {
    const db = await ownerDb().connect();
    let incident: string | undefined;
    try {
      await db.query("BEGIN");
      const queue = (incidentId: string, event: string) => db.query(
        `INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload)
         SELECT 'inc:' || $1::text || ':' || $2 || ':0:' || c, $3::uuid, c, $1::uuid, $2::notify_event, '{}' FROM unnest($4::uuid[]) AS c`,
        [incidentId, event, s.id, channels]);
      for (const r of rounds) {
        const regions = r.regions ?? ["fra", "iad", "sin"];
        const counted = (r.results ?? []).filter((x) => !x.late && !x.unhealthy && x.source !== "PROBE_UNAVAILABLE");
        await db.query(
          `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at, verdict, reporting, failures,
                               closed_at, close_reason)
           VALUES ($1, $2, $3, $4, $1, $1::timestamptz + interval '40 seconds', $5, $6, $7, now(), 'ALL_REPORTED')`,
          [r.at, id, regions, Math.floor(regions.length / 2) + 1, r.verdict, counted.length, counted.filter((x) => x.ok === false).length]);
        for (const x of r.results ?? []) await addResult(db, id, r.at, x);
        if (r.opens) {
          incident = (await db.query(
            "INSERT INTO incidents (monitor_id, user_id, first_failure_at, error_class) VALUES ($1, $2, $3, 'HTTP_STATUS') RETURNING id",
            [id, s.id, r.at])).rows[0].id as string;
          await queue(incident, "DOWN");
        }
        if (r.resolves) {
          const { rows } = await db.query(
            "UPDATE incidents SET status = 'RESOLVED', resolved_at = now() WHERE monitor_id = $1 AND status <> 'RESOLVED' RETURNING id", [id]);
          await queue(rows[0].id, "RECOVERED");
        }
      }
      await db.query("COMMIT");
    } catch (err) {
      await db.query("ROLLBACK");
      throw err;
    } finally {
      db.release();
    }
    return incident;
  }

  const get = (id: string, at: string | Date, who = s) =>
    who.c.get(`/api/v2/monitors/${id}/rounds/${at instanceof Date ? at.toISOString() : at}`).set("Cookie", who.cookie);
  const read = async (id: string, at: string | Date) => {
    const res = await get(id, at);
    expect(res.status, res.text).toBe(200);
    return res.body;
  };
  const iso = (n: number) => minute(n).toISOString();

  describe("an outage from start to end", () => {
    let id: string;
    let incident: string;
    const fine: Result[] = ["fra", "iad", "sin"].map((region) => ({ region, status: 200 }));
    const bad: Result[] = [
      { region: "fra", ok: false, status: 503, error: "HTTP_STATUS", detail: "got 503" }, { region: "iad", ok: false, error: "TIMEOUT" },
      { region: "sin", status: 200 },
    ];

    beforeAll(async () => {
      id = await monitor();
      const [sent, skipped, old] = [await channel("Sent"), await channel("Skipped"), await channel("Old")];
      const channels = [sent, skipped, old];
      await commit(id, [{ at: minute(0), verdict: "UP", results: fine }]);
      await commit(id, [{ at: minute(1), verdict: "DOWN", results: bad }]);
      await commit(id, [{ at: minute(2), verdict: "UNKNOWN", results: [
        { region: "fra", late: true }, { region: "iad", ok: false, source: "PROBE_UNAVAILABLE", error: "PROBE_UNAVAILABLE" },
      ] }]);
      incident = (await commit(id, [{ at: minute(3), verdict: "DOWN", results: bad, opens: true }], channels))!;
      await commit(id, [{ at: minute(4), verdict: "DEGRADED", results: [{ region: "fra", status: 301 }, bad[1]!, fine[2]!] }]);
      await commit(id, [{ at: minute(5), verdict: "UP", results: fine, resolves: true }], [sent]);
      await commit(id, [{ at: minute(6), verdict: "UP", results: fine }]);
      await ownerDb().query(
        `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at)
         VALUES ($1, $2, '{fra,iad,sin}', 2, $1, $1::timestamptz + interval '40 seconds')`, [minute(7), id]);
      await addResult(ownerDb(), id, minute(7), { region: "sin", status: 200 });

      const down = "incident_id = $1 AND event_type = 'DOWN' AND channel_id = $2";
      await ownerDb().query(`UPDATE outbox SET status = 'DELIVERED', delivered_at = now(), attempts = 1 WHERE ${down}`, [incident, sent]);
      await ownerDb().query(
        `UPDATE outbox SET status = 'DELIVERED', delivered_at = now(), last_error = $3 WHERE ${down}`, [incident, skipped, skipNote("channel disabled")]);
      // Delivered more than 7 days ago: only the delivery log is left.
      await ownerDb().query(
        `INSERT INTO alert_deliveries (idempotency_key, user_id, channel_id, attempt, delivered, at)
         SELECT idempotency_key, user_id, channel_id, n, n = 2, now() FROM outbox, generate_series(1, 2) AS n WHERE ${down}`, [incident, old]);
      await ownerDb().query(`DELETE FROM outbox WHERE ${down}`, [incident, old]);
    });

    it("a healthy round, with every field", async () => {
      const body = await read(id, minute(0));
      expect(body).toEqual({
        round: {
          scheduledAt: iso(0), dispatchedAt: iso(0), deadlineAt: new Date(t0 + 40_000).toISOString(), closedAt: expect.any(String),
          closeReason: "ALL_REPORTED", expectedRegions: ["fra", "iad", "sin"], quorum: 2, verdict: "UP", reporting: 3, failures: 0,
          results: ["fra", "iad", "sin"].map((region) => ({
            region, source: "PROBE", startedAt: iso(0), receivedAt: new Date(t0 + 1000).toISOString(), ok: true, statusCode: 200,
            errorClass: null, errorDetail: null, dnsMs: 5, connectMs: 10, tlsMs: 20, ttfbMs: 40, totalMs: 75, resolvedIp: "93.184.215.14",
            tlsNotAfter: null, late: false, probeUnhealthy: false, isAnomaly: false, isColdStart: false,
          })),
          before: [], incident: null, alerts: [],
        },
        previousAt: null, nextAt: iso(1),
      });
    });

    it("the first failed round has no incident yet", async () => {
      const { round } = await read(id, minute(1));
      expect(round).toMatchObject({ verdict: "DOWN", failures: 2, incident: null, alerts: [] });
      expect(round.results[0]).toMatchObject({ statusCode: 503, errorClass: "HTTP_STATUS", errorDetail: "got 503" });
    });

    it("late answers, a probe that couldn't run and a silent region", async () => {
      const { round } = await read(id, minute(2));
      expect(round).toMatchObject({ verdict: "UNKNOWN", reporting: 0, expectedRegions: ["fra", "iad", "sin"] });
      expect(round.results.map((r: any) => [r.region, r.source, r.late])).toEqual([["fra", "PROBE", true], ["iad", "PROBE_UNAVAILABLE", false]]);
    });

    it("the round that opened the incident has its alerts", async () => {
      const res = await get(id, minute(3));
      const { round, previousAt, nextAt } = res.body;
      expect(round.incident).toEqual({
        id: incident, status: "RESOLVED", firstFailureAt: iso(3), openedAt: round.closedAt, resolvedAt: expect.any(String),
        openedHere: true, resolvedHere: false,
      });
      expect(round.before).toEqual([
        { scheduledAt: iso(2), verdict: "UNKNOWN" }, { scheduledAt: iso(1), verdict: "DOWN" }, { scheduledAt: iso(0), verdict: "UP" },
      ]);
      const same = { channelType: "DISCORD", event: "DOWN", queuedAt: round.closedAt };
      expect(round.alerts).toEqual([
        { ...same, channelName: "Old", status: "DELIVERED", skipReason: null, deliveredAt: expect.any(String), attempts: 2 },
        { ...same, channelName: "Sent", status: "DELIVERED", skipReason: null, deliveredAt: expect.any(String), attempts: 1 },
        { ...same, channelName: "Skipped", status: "SKIPPED", skipReason: "channel disabled", deliveredAt: null, attempts: 0 },
      ]);
      expect({ previousAt, nextAt }).toEqual({ previousAt: iso(2), nextAt: iso(4) });
      expect(res.text).not.toMatch(/hidden|secret-config/); // the probe's id and version, the channel's config
    });

    it("rounds during, at the end of and after the incident", async () => {
      const during = (await read(id, minute(4))).round;
      expect(during.incident).toMatchObject({ id: incident, openedHere: false, resolvedHere: false });
      expect(during.alerts).toEqual([]);
      expect(during.results[0]).toMatchObject({ ok: true, statusCode: 301 });
      const end = (await read(id, minute(5))).round;
      expect(end.incident).toMatchObject({ id: incident, openedHere: false, resolvedHere: true, resolvedAt: end.closedAt });
      expect(end.alerts).toMatchObject([{ channelName: "Sent", event: "RECOVERED", status: "PENDING", deliveredAt: null }]);
      expect((await read(id, minute(6))).round).toMatchObject({ incident: null, alerts: [] });
    });

    it("an open round", async () => {
      expect(await read(id, minute(7))).toMatchObject({
        round: { closedAt: null, closeReason: null, verdict: null, reporting: null, failures: null, results: [{ region: "sin" }], incident: null },
        previousAt: iso(6), nextAt: null,
      });
      expect((await read(id, minute(6))).nextAt).toBeNull(); // only closed rounds are neighbours
    });

    it("someone else's, unknown and bad times", async () => {
      const other = await signUp(t.app, "round-other");
      const theirs = await get(id, minute(0), other);
      expect(theirs.status).toBe(404);
      expect(theirs.body).toEqual((await get("00000000-0000-4000-8000-000000000000", minute(0), other)).body);
      expect((await get(id, minute(30))).body).toEqual({ error: { code: "NOT_FOUND", message: "Round not found" } });
      expect((await get(id, "9999-12-31T23:59:59.999Z")).status).toBe(404);
      for (const bad of ["yesterday", "0000-01-01T00:00:00.000Z", String(t0), "2026-12-01", "2026-13-01T00:00:00.000Z", "2026-12-01T00:00:00.000+01:00", "%00"]) {
        expect((await get(id, bad)).status, bad).toBe(400);
      }
    });
  });

  it("a commit that closed a backlog: each change belongs to one of its rounds", async () => {
    const id = await monitor();
    await commit(id, [{ at: minute(0), verdict: "DOWN" }]);
    await commit(id, [
      { at: minute(1), verdict: "UNKNOWN" }, { at: minute(2), verdict: "DOWN", opens: true }, { at: minute(3), verdict: "DOWN" },
      { at: minute(4), verdict: "UP" }, { at: minute(5), verdict: "UP", resolves: true }, { at: minute(6), verdict: "UP" },
    ], [await channel("Backlog")]);
    const seen = [];
    for (let n = 0; n <= 6; n++) {
      const { incident, alerts } = (await read(id, minute(n))).round;
      seen.push([incident && [incident.openedHere, incident.resolvedHere], alerts.map((a: { event: string }) => a.event)]);
    }
    expect(seen).toEqual([
      [null, []], [null, []], [[true, false], ["DOWN"]], [[false, false], []], [[false, false], []], [[false, true], ["RECOVERED"]], [null, []],
    ]);
  });

  it("an open round during an incident has it", async () => {
    const id = await monitor();
    const incident = await commit(id, [{ at: minute(0), verdict: "DOWN", opens: true }]);
    await ownerDb().query(
      "INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at) VALUES ($1, $2, '{fra}', 1, $1)", [minute(1), id]);
    expect((await read(id, minute(1))).round).toMatchObject({
      closedAt: null, results: [], incident: { id: incident, status: "OPEN", resolvedAt: null, openedHere: false, resolvedHere: false }, alerts: [],
    });
  });

  it("a cron job's round is found by the time in the list, whatever the database keeps below a millisecond", async () => {
    const id = await monitor("HEARTBEAT");
    await ownerDb().query(
      `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, verdict, reporting, failures, closed_at, close_reason)
       SELECT $1::timestamptz + us * interval '1 microsecond', $2, '{hb}', 1, $1, 'DOWN', 1, 1, now(), 'ALL_REPORTED'
       FROM unnest('{123000,1123999,2123500}'::int[]) AS us`, [minute(0), id]);
    await ownerDb().query(
      `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, error_class)
       SELECT scheduled_at, monitor_id, 'hb', 'HEARTBEAT_MISSED', 'scheduler', scheduled_at, scheduled_at, false, 'MISSED' FROM rounds
       WHERE monitor_id = $1`, [id]);
    const { rounds } = (await s.c.get(`/api/v2/monitors/${id}/rounds`).set("Cookie", s.cookie)).body;
    expect(rounds).toHaveLength(3);
    for (const [i, r] of rounds.entries()) {
      const body = await read(id, r.scheduledAt);
      expect(body.round).toMatchObject({
        scheduledAt: r.scheduledAt, dispatchedAt: null, expectedRegions: ["hb"], results: [{ region: "hb", source: "HEARTBEAT_MISSED" }],
      });
      expect([body.nextAt, body.previousAt]).toEqual([rounds[i - 1]?.scheduledAt ?? null, rounds[i + 1]?.scheduledAt ?? null]);
    }
  });

  it("at most BEFORE_LIMIT earlier rounds", async () => {
    const id = await monitor();
    await commit(id, Array.from({ length: BEFORE_LIMIT + 3 }, (_, n) => ({ at: minute(-n), verdict: "UP" as const })));
    const { before } = (await read(id, minute(0))).round;
    expect(before).toHaveLength(BEFORE_LIMIT);
    expect(before[0]).toEqual({ scheduledAt: iso(-1), verdict: "UP" });
  });
});
