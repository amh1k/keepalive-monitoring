import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { signLink } from "../../src/lib/links.js";
import { closeOwnerDb, client, makeApp, ORIGIN, ownerDb, seedIncident, signUp, TEST_LINK_SECRET, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

describeDb("ack links", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const link = (id: string, purpose: "ack" | "verify-email" = "ack", now?: Date) => signLink(TEST_LINK_SECRET, purpose, id, 3600, now);
  const events = async (id: string) =>
    (await ownerDb().query("SELECT kind::text AS kind, actor_user_id, data FROM incident_events WHERE incident_id = $1", [id])).rows;
  const status = async (id: string) => (await ownerDb().query("SELECT status, acknowledged_by FROM incidents WHERE id = $1", [id])).rows[0];

  it("GET on an ack link changes nothing", async () => {
    const s = await signUp(t.app, "ack");
    const { incidentId } = await seedIncident(s.id, { name: "Checkout" });
    const res = await client(t.app).get(`/api/v2/ack/${link(incidentId)}`);
    expect(res.status).toBe(200);
    expect(res.body.incident).toMatchObject({ id: incidentId, monitorName: "Checkout", status: "OPEN", summary: "All regions get 5xx" });
    expect((await status(incidentId)).status).toBe("OPEN");
    expect(await events(incidentId)).toEqual([]);
  });

  it("POST on an ack link acknowledges", async () => {
    const s = await signUp(t.app, "ack");
    const { incidentId } = await seedIncident(s.id);
    const noOrigin = await request(t.app).post(`/api/v2/ack/${link(incidentId)}`);
    expect(noOrigin.status).toBe(403);
    expect(noOrigin.body.error.code).toBe("BAD_ORIGIN");
    const res = await client(t.app).post(`/api/v2/ack/${link(incidentId)}`);
    expect(res.status).toBe(200);
    expect(res.body.incident).toMatchObject({ id: incidentId, status: "ACKNOWLEDGED" });
    expect(await status(incidentId)).toEqual({ status: "ACKNOWLEDGED", acknowledged_by: null });
    expect(await events(incidentId)).toEqual([{ kind: "ACKNOWLEDGED", actor_user_id: null, data: { via: "link" } }]);
    const detail = await s.c.get(`/api/v2/incidents/${incidentId}`).set("Cookie", s.cookie);
    expect(detail.body.incident.timeline[0].actor).toBe("link");
  });

  it("ack tokens are checked", async () => {
    const s = await signUp(t.app, "ack");
    const { incidentId } = await seedIncident(s.id);
    const c = client(t.app);
    const tok = link(incidentId);
    const tampered = await c.get(`/api/v2/ack/${tok.slice(0, -2)}${tok.endsWith("AA") ? "BB" : "AA"}`);
    expect(tampered.status).toBe(400);
    expect(tampered.body.error.code).toBe("LINK_INVALID");
    const expired = await c.post(`/api/v2/ack/${signLink(TEST_LINK_SECRET, "ack", incidentId, 10, new Date(Date.now() - 3600_000))}`);
    expect(expired.status).toBe(410);
    expect(expired.body.error.code).toBe("LINK_EXPIRED");
    const wrong = await c.post(`/api/v2/ack/${link(incidentId, "verify-email")}`);
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe("LINK_INVALID");
    expect((await status(incidentId)).status).toBe("OPEN");
    const gone = await c.get(`/api/v2/ack/${link("00000000-0000-4000-8000-000000000000")}`);
    expect(gone.status).toBe(404);
  });

  it("an ack token cannot verify an email", async () => {
    const s = await signUp(t.app, "ack");
    const { incidentId } = await seedIncident(s.id);
    const res = await client(t.app).post("/api/v2/channels/verify").send({ token: link(incidentId) });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("LINK_INVALID");
  });

  it("the ack routes are rate limited", async () => {
    const c = client(t.app);
    const tok = link("00000000-0000-4000-8000-000000000000");
    for (let i = 0; i < 20; i++) expect((await c.get(`/api/v2/ack/${tok}`)).status).toBe(404);
    const res = await c.get(`/api/v2/ack/${tok}`);
    expect(res.status).toBe(429);
    expect(res.headers.origin ?? ORIGIN).toBeTruthy();
  });
});
