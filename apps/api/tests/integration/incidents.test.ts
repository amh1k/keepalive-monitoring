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

  it("detail tells an alert that was skipped from one that was delivered", async () => {
    const s = await signUp(t.app, "inc-skip");
    const { incidentId } = await seedIncident(s.id);
    for (const [name, note] of [["off", "skipped: demo feed off"], ["twice", "skipped: already delivered"], ["sent", null]]) {
      const enc = encrypt(t.deps.config.encKeys, Buffer.from('{"url":"https://x.example"}'), AAD_CHANNEL_CONFIG);
      await ownerDb().query(
        `WITH c AS (INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id) VALUES ($1, 'WEBHOOK', $2, $3, $4) RETURNING id)
         INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, status, attempts, last_error, delivered_at)
         SELECT 'inc:' || $5 || ':DOWN:0:' || c.id, $1::uuid, c.id, $5::uuid, 'DOWN', '{}', 'DELIVERED', 1, $6, now() FROM c`,
        [s.id, name, enc.data, enc.keyId, incidentId, note]);
    }
    const { alerts } = (await s.c.get(`/api/v2/incidents/${incidentId}`).set("Cookie", s.cookie)).body.incident;
    const by = Object.fromEntries(alerts.map((a: { channelName: string }) => [a.channelName, a]));
    expect(by.off).toMatchObject({ status: "SKIPPED", skipReason: "demo feed off", lastError: null, deliveredAt: null });
    for (const name of ["twice", "sent"]) {
      expect(by[name]).toMatchObject({ status: "DELIVERED", skipReason: null, lastError: null, deliveredAt: expect.any(String) });
    }
  });

  it("detail names the suspected deploy until it is deleted", async () => {
    const s = await signUp(t.app, "inc-dep");
    const other = await signUp(t.app, "inc-dep");
    const { incidentId } = await seedIncident(s.id);
    const url = `/api/v2/incidents/${incidentId}`;
    const detail = async () => (await s.c.get(url).set("Cookie", s.cookie)).body.incident;
    expect((await detail()).suspectedDeploy).toBeNull();

    const at = "2026-12-22T10:00:00.000Z";
    const deployId = (await ownerDb().query(
      `INSERT INTO deploys (user_id, service, version, deployed_at) VALUES ($1, 'api', '1.4.2', $2) RETURNING id`,
      [s.id, at])).rows[0].id;
    const summary = "All regions get 5xx api 1.4.2 was deployed 3 minutes before the first failure and may be related.";
    await ownerDb().query("UPDATE incidents SET suspected_deploy_id = $2, summary = $3 WHERE id = $1", [incidentId, deployId, summary]);
    expect(await detail()).toMatchObject({
      summary, suspectedDeploy: { id: deployId, service: "api", version: "1.4.2", deployedAt: at },
    });
    expect((await other.c.get(url).set("Cookie", other.cookie)).status).toBe(404);

    await ownerDb().query("DELETE FROM deploys WHERE id = $1", [deployId]);
    expect(await detail()).toMatchObject({ summary, suspectedDeploy: null });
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

  it("an update is public and append-only", async () => {
    const s = await signUp(t.app, "inc-upd");
    const { incidentId } = await seedIncident(s.id);
    const url = `/api/v2/incidents/${incidentId}`;
    const post = (body: object) => s.c.post(`${url}/updates`).set("Cookie", s.cookie).send(body);
    const res = await post({ message: "  We found the cause.\nA fix is on its way. " });
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = "We found the cause.\nA fix is on its way.";
    expect(res.body.update).toEqual({
      id: expect.any(String), at: expect.any(String), kind: "STATUS_UPDATE", actor: "user", data: { body },
    });
    const { rows } = await ownerDb().query(
      "SELECT id::text AS id, kind::text AS kind, is_public, actor_user_id, data FROM incident_events WHERE incident_id = $1", [incidentId]);
    expect(rows).toEqual([{ id: res.body.update.id, kind: "STATUS_UPDATE", is_public: true, actor_user_id: s.id, data: { body } }]);
    // The owner sees it in the timeline.
    const detail = await s.c.get(url).set("Cookie", s.cookie);
    expect(detail.headers["cache-control"]).toBe("no-store");
    expect(detail.body.incident.timeline).toEqual([res.body.update]);
    expect(detail.body.incident.status).toBe("OPEN");

    for (const bad of [{}, { message: "" }, { message: " \n " }, { message: "x".repeat(1001) }, { message: "a\u0000b" }, { message: "x", isPublic: false }]) {
      const r = await post(bad);
      expect(r.status, JSON.stringify(bad).slice(0, 40)).toBe(400);
      expect(r.body.error.code).toBe("VALIDATION_FAILED");
    }
    // No route changes or removes one, and the API's role may not.
    const id = res.body.update.id;
    expect((await s.c.patch(`${url}/updates/${id}`).set("Cookie", s.cookie).send({ message: "x" })).status).toBe(404);
    expect((await s.c.delete(`${url}/updates/${id}`).set("Cookie", s.cookie)).status).toBe(404);
    await expect(t.deps.prisma.$executeRaw`UPDATE incident_events SET data = '{}' WHERE incident_id = ${incidentId}::uuid`).rejects.toThrow();
    await expect(t.deps.prisma.$executeRaw`DELETE FROM incident_events WHERE incident_id = ${incidentId}::uuid`).rejects.toThrow();
    expect(await events(incidentId)).toHaveLength(1);
    // A resolved incident still takes one: "what happened".
    const old = await seedIncident(s.id, { status: "RESOLVED" });
    expect((await s.c.post(`/api/v2/incidents/${old.incidentId}/updates`).set("Cookie", s.cookie).send({ message: "x".repeat(1000) })).status).toBe(201);
  });

  it("updates are for the owner of the incident, not for guests", async () => {
    const a = await signUp(t.app, "inc-upd");
    const b = await signUp(t.app, "inc-upd");
    const g = await signInGuest(t.app);
    const own = await seedIncident(a.id);
    const guests = await seedIncident(g.id);
    const post = (s: typeof a, id: string) => s.c.post(`/api/v2/incidents/${id}/updates`).set("Cookie", s.cookie).send({ message: "Hello" });
    for (const id of [own.incidentId, guests.incidentId, "not-a-uuid"]) {
      const r = await post(b, id);
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe("NOT_FOUND");
    }
    const r = await post(g, guests.incidentId);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("GUEST_NOT_ALLOWED");
    expect(await events(own.incidentId)).toEqual([]);
    expect(await events(guests.incidentId)).toEqual([]);
  });

  it("an incident takes at most 20 updates, also in parallel", async () => {
    const s = await signUp(t.app, "inc-upd");
    const { incidentId } = await seedIncident(s.id);
    // Other events don't count.
    await ownerDb().query("INSERT INTO incident_events (incident_id, kind) VALUES ($1, 'OPENED'), ($1, 'ALERT_QUEUED')", [incidentId]);
    await ownerDb().query(
      `INSERT INTO incident_events (incident_id, kind, is_public, data)
       SELECT $1::uuid, 'STATUS_UPDATE', true, '{"body":"x"}' FROM generate_series(1, 18)`, [incidentId]);
    const res = await Promise.all(Array.from({ length: 6 }, () =>
      s.c.post(`/api/v2/incidents/${incidentId}/updates`).set("Cookie", s.cookie).send({ message: "Still working on it" })));
    expect(res.map((r) => r.status).sort()).toEqual([201, 201, 409, 409, 409, 409]);
    for (const r of res.filter((r) => r.status === 409)) expect(r.body.error.code).toBe("STATUS_UPDATE_LIMIT");
    expect((await events(incidentId)).filter((e) => e.kind === "STATUS_UPDATE")).toHaveLength(20);
  });
});
