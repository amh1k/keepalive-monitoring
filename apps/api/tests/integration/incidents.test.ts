import { afterAll, beforeAll, expect, it } from "vitest";
import { encrypt, AAD_CHANNEL_CONFIG } from "../../src/lib/secrets.js";
import { closeOwnerDb, makeApp, ownerDb, seedIncident, signUp, signInGuest, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

describeDb("incidents", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const events = async (id: string) =>
    (await ownerDb().query("SELECT kind::text AS kind, actor_user_id, data FROM incident_events WHERE incident_id = $1 ORDER BY at, id", [id])).rows;
  const incident = async (id: string) => (await ownerDb().query("SELECT * FROM incidents WHERE id = $1", [id])).rows[0];

  it("deleting a monitor deletes its incidents", async () => {
    const a = await signUp(t.app, "inc-del");
    const { monitorId, incidentId } = await seedIncident(a.id);
    const old = await seedIncident(a.id, { monitorId, status: "RESOLVED", openedAgoS: 3600 });
    const other = await seedIncident(a.id);
    expect((await a.c.delete(`/api/v2/monitors/${monitorId}`).set("Cookie", a.cookie)).status).toBe(204);
    expect(await incident(incidentId)).toBeUndefined();
    expect(await incident(old.incidentId)).toBeUndefined();
    expect((await a.c.get(`/api/v2/incidents/${incidentId}`).set("Cookie", a.cookie)).status).toBe(404);
    const list = await a.c.get("/api/v2/incidents").set("Cookie", a.cookie);
    expect(list.body.incidents.map((i: { id: string }) => i.id)).toEqual([other.incidentId]);
  });

  it("incidents are scoped to their owner", async () => {
    const a = await signUp(t.app, "inc");
    const b = await signUp(t.app, "inc");
    const { incidentId } = await seedIncident(a.id);
    const list = await b.c.get("/api/v2/incidents").set("Cookie", b.cookie);
    expect(list.status).toBe(200);
    expect(list.body.incidents).toEqual([]);
    expect((await b.c.get(`/api/v2/incidents/${incidentId}`).set("Cookie", b.cookie)).status).toBe(404);
    expect((await b.c.post(`/api/v2/incidents/${incidentId}/ack`).set("Cookie", b.cookie)).status).toBe(404);
    expect((await incident(incidentId)).status).toBe("OPEN");
    expect(await events(incidentId)).toEqual([]);
  });

  it("list filters by status and monitor", async () => {
    const s = await signUp(t.app, "inc");
    const resolved = await seedIncident(s.id, { status: "RESOLVED", openedAgoS: 300 });
    const acked = await seedIncident(s.id, { status: "ACKNOWLEDGED", openedAgoS: 200 });
    const open = await seedIncident(s.id, { status: "OPEN", openedAgoS: 100 });
    const ids = (r: { body: { incidents: { id: string }[] } }) => r.body.incidents.map((i) => i.id);
    const all = await s.c.get("/api/v2/incidents?status=all").set("Cookie", s.cookie);
    expect(ids(all)).toEqual([open.incidentId, acked.incidentId, resolved.incidentId]);
    const openOnly = await s.c.get("/api/v2/incidents?status=open").set("Cookie", s.cookie);
    expect(ids(openOnly)).toEqual([open.incidentId, acked.incidentId]);
    const byMonitor = await s.c.get(`/api/v2/incidents?monitorId=${acked.monitorId}`).set("Cookie", s.cookie);
    expect(ids(byMonitor)).toEqual([acked.incidentId]);
    expect((await s.c.get("/api/v2/incidents?limit=0").set("Cookie", s.cookie)).status).toBe(400);
  });

  it("detail has the timeline and the alerts", async () => {
    const s = await signUp(t.app, "inc");
    const { incidentId } = await seedIncident(s.id, { status: "RESOLVED" });
    const chans: string[] = [];
    for (const name of ["Ops Discord", "Ops hook"]) {
      const enc = encrypt(t.deps.config.encKeys, Buffer.from('{"url":"https://x.example"}'), AAD_CHANNEL_CONFIG);
      chans.push((await ownerDb().query(
        `INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id) VALUES ($1, 'WEBHOOK', $2, $3, $4) RETURNING id`,
        [s.id, name, enc.data, enc.keyId])).rows[0].id);
    }
    for (const [i, kind] of ["OPENED", "ALERT_QUEUED", "ALERT_DELIVERED", "RESOLVED"].entries()) {
      await ownerDb().query(
        `INSERT INTO incident_events (incident_id, kind, at) VALUES ($1, $2::incident_event_kind, now() - make_interval(secs => $3))`,
        [incidentId, kind, 40 - i * 10]);
    }
    await ownerDb().query(
      `INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, status, delivered_at)
       VALUES ('inc:' || $3 || ':DOWN:0:' || $1, $4::uuid, $1::uuid, $3::uuid, 'DOWN', '{}', 'DELIVERED', now()),
              ('inc:' || $3 || ':DOWN:0:' || $2, $4::uuid, $2::uuid, $3::uuid, 'DOWN', '{}', 'PENDING', NULL)`,
      [chans[0], chans[1], incidentId, s.id]);
    const res = await s.c.get(`/api/v2/incidents/${incidentId}`).set("Cookie", s.cookie);
    expect(res.status).toBe(200);
    const d = res.body.incident;
    expect(d.timeline.map((e: { kind: string }) => e.kind)).toEqual(["OPENED", "ALERT_QUEUED", "ALERT_DELIVERED", "RESOLVED"]);
    expect(d.timeline.every((e: { actor: string }) => e.actor === "system")).toBe(true);
    expect(d.alerts).toHaveLength(2);
    expect(d.alerts.map((a: { channelName: string; status: string }) => [a.channelName, a.status]).sort())
      .toEqual([["Ops Discord", "DELIVERED"], ["Ops hook", "PENDING"]]);
    expect(d.timeToDetectMs).toBe(Date.parse(d.openedAt) - Date.parse(d.firstFailureAt));
    expect(d.timeToDetectMs).toBe(20_000);
    expect(d.durationMs).toBe(Date.parse(d.resolvedAt) - Date.parse(d.openedAt));
  });

  it("acknowledge sets the columns and the event", async () => {
    const s = await signUp(t.app, "inc");
    const { incidentId } = await seedIncident(s.id);
    const res = await s.c.post(`/api/v2/incidents/${incidentId}/ack`).set("Cookie", s.cookie);
    expect(res.status).toBe(200);
    expect(res.body.incident).toMatchObject({ id: incidentId, status: "ACKNOWLEDGED" });
    const row = await incident(incidentId);
    expect(row).toMatchObject({ status: "ACKNOWLEDGED", acknowledged_by: s.id });
    expect(row.acknowledged_at).not.toBeNull();
    expect(await events(incidentId)).toEqual([{ kind: "ACKNOWLEDGED", actor_user_id: s.id, data: {} }]);
  });

  it("acknowledge is idempotent", async () => {
    const s = await signUp(t.app, "inc");
    const { incidentId } = await seedIncident(s.id);
    const first = await s.c.post(`/api/v2/incidents/${incidentId}/ack`).set("Cookie", s.cookie);
    const second = await s.c.post(`/api/v2/incidents/${incidentId}/ack`).set("Cookie", s.cookie);
    expect(second.status).toBe(200);
    expect(second.body.incident.acknowledgedAt).toBe(first.body.incident.acknowledgedAt);
    expect(await events(incidentId)).toHaveLength(1);
    const resolved = await seedIncident(s.id, { status: "RESOLVED" });
    const r = await s.c.post(`/api/v2/incidents/${resolved.incidentId}/ack`).set("Cookie", s.cookie);
    expect(r.status).toBe(200);
    expect(r.body.incident.status).toBe("RESOLVED");
    expect(await events(resolved.incidentId)).toEqual([]);
  });

  it("guests may acknowledge their own", async () => {
    const g = await signInGuest(t.app);
    const { incidentId } = await seedIncident(g.id);
    const res = await g.c.post(`/api/v2/incidents/${incidentId}/ack`).set("Cookie", g.cookie);
    expect(res.status).toBe(200);
    expect(res.body.incident.status).toBe("ACKNOWLEDGED");
  });

  it("an acknowledged incident still resolves", async () => {
    const s = await signUp(t.app, "inc");
    const { incidentId } = await seedIncident(s.id);
    await s.c.post(`/api/v2/incidents/${incidentId}/ack`).set("Cookie", s.cookie);
    // The evaluator's resolve statement (DATABASE 4.5).
    const { rowCount } = await ownerDb().query(
      `UPDATE incidents SET status = 'RESOLVED', resolved_at = now() WHERE id = $1 AND status <> 'RESOLVED'`, [incidentId]);
    expect(rowCount).toBe(1);
    expect((await incident(incidentId)).status).toBe("RESOLVED");
  });
});
