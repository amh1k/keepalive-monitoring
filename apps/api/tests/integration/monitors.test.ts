import { fromJsonString } from "@bufbuild/protobuf";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MonitorEvent_Op, MonitorEventSchema } from "../../src/gen/keepalive/v1/events_pb.js";
import { targetDayKey } from "../../src/lib/rediskeys.js";
import { AAD_MONITOR_HEADERS, decrypt } from "../../src/lib/secrets.js";
import { parseTraceparent } from "../../src/lib/trace.js";
import { MONITOR_EVENTS_CHANNEL } from "../../src/monitors/events.js";
import { signUp,
  CLOSED_PORT, client, closeOwnerDb, makeApp, ownerDb, sessionCookies, type TestApp, uniqueEmail,
} from "./helpers.js";
import { describeDb, env } from "./setup.js";

// No real DNS in tests: one name resolves to loopback, everything else to a public address.
vi.mock("node:dns/promises", async (orig) => {
  const real = await orig<typeof import("node:dns/promises")>();
  const lookup = async (host: string) => {
    if (host === "evil.test") return [{ address: "127.0.0.1", family: 4 }];
    const all = [{ address: "93.184.215.14", family: 4 }];
    return host === "mixed.test" ? [...all, { address: "fd00::1", family: 6 }] : all;
  };
  return { ...real, default: { ...real, lookup }, lookup };
});

const PASSWORD = "correct horse battery";
const SECRET = "Bearer s3cret-value-xyz";

describeDb("monitors", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp({ KA_MAX_MONITORS_TOTAL: "100000000" });
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  type Session = { cookie: string; id: string; c: ReturnType<typeof client> };
  const member = async (): Promise<Session> => {
    const s = await signUp(t.app, "mon");
    return { cookie: s.cookie, id: s.id, c: s.c };
  };
  const guest = async (): Promise<Session> => {
    const c = client(t.app);
    const res = await c.post("/api/v2/auth/guest");
    expect(res.status).toBe(201);
    return { cookie: sessionCookies(res), id: res.body.user.id, c };
  };
  const create = (s: Session, body: object = {}) =>
    s.c.post("/api/v2/monitors").set("Cookie", s.cookie).send({ type: "HTTP", name: "Site", target: "https://example.com/", ...body });
  /** Inserts n monitors directly, as the owner. */
  const seed = (userId: string, n: number) =>
    ownerDb().query(
      `INSERT INTO monitors (user_id, type, name, target) SELECT $1, 'HTTP', 'seed', 'https://example.com' FROM generate_series(1, $2)`,
      [userId, n],
    );

  it("regions lists the enabled regions", async () => {
    const res = await client(t.app).get("/api/v2/regions");
    expect(res.status).toBe(200);
    expect(res.body.regions).toEqual(
      expect.arrayContaining([{ code: "fra", displayName: "Frankfurt", latitude: 50.11, longitude: 8.68 }]),
    );
  });

  it("create and read back", async () => {
    const s = await member();
    const res = await create(s, { headers: { Authorization: SECRET, "X-Trace": "abc-trace-value" }, tags: ["prod"] });
    expect(res.status).toBe(201);
    const m = res.body.monitor;
    expect(m).toMatchObject({
      type: "HTTP", name: "Site", target: "https://example.com/", method: "GET", headerNames: ["Authorization", "X-Trace"],
      expectStatus: [[200, 399]], timeoutMs: 10000, intervalS: 60, regions: ["fra", "iad", "sin"], quorum: null,
      failureThreshold: 2, recoveryThreshold: 2, tags: ["prod"], configVersion: 1, pausedAt: null, state: null, latest: [],
    });
    const { rows } = await ownerDb().query(`SELECT headers_enc, enc_key_id FROM monitors WHERE id = $1`, [m.id]);
    const plain = decrypt(t.deps.config.encKeys, rows[0].enc_key_id, rows[0].headers_enc, AAD_MONITOR_HEADERS);
    expect(JSON.parse(plain.toString())).toEqual({ Authorization: SECRET, "X-Trace": "abc-trace-value" });

    const responses = [
      res,
      await s.c.get(`/api/v2/monitors/${m.id}`).set("Cookie", s.cookie),
      await s.c.get("/api/v2/monitors").set("Cookie", s.cookie),
      await s.c.patch(`/api/v2/monitors/${m.id}`).set("Cookie", s.cookie).send({ name: "Renamed" }),
    ];
    for (const r of responses) {
      expect(r.status).toBe(200 + (r === res ? 1 : 0));
      expect(JSON.stringify(r.body)).not.toContain("s3cret");
      expect(JSON.stringify(r.body)).not.toContain("abc-trace-value");
    }
    expect(responses[2]!.body.monitors).toEqual([
      { id: m.id, name: "Site", type: "HTTP", target: "https://example.com/", pausedAt: null, state: null },
    ]);
  });

  it("unsafe targets are refused", async () => {
    const s = await member();
    for (const target of [
      "http://localhost", "http://10.0.0.1", "http://[::1]", "file:///etc/passwd", "https://u:p@example.com", "http://evil.test/",
    ]) {
      const res = await create(s, { target });
      expect(res.status, target).toBe(400);
    }
    const { rows } = await ownerDb().query(`SELECT count(*)::int AS n FROM monitors WHERE user_id = $1`, [s.id]);
    expect(rows[0].n).toBe(0);
  });

  it("validation: unknown regions, quorum, guest interval", async () => {
    const s = await member();
    expect((await create(s, { regions: ["xyz"] })).status).toBe(400);
    expect((await create(s, { regions: ["fra"], quorum: 2 })).status).toBe(400);
    expect((await create(s, { intervalS: 30 })).status).toBe(201);
    const g = await guest();
    const r = await create(g, { intervalS: 30 });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("validation: a max latency beyond the int4 column is a 400, not a 500", async () => {
    const s = await member();
    const r = await create(s, { maxLatencyMs: 5_000_000_000 });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("limits", async () => {
    const m = await member();
    await seed(m.id, 20);
    const over = await create(m);
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe("LIMIT_REACHED");

    const g = await guest();
    await seed(g.id, 3);
    expect((await create(g)).status).toBe(409);

    const p = await member();
    await seed(p.id, 18);
    const results = await Promise.all(Array.from({ length: 5 }, () => create(p)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
  });

  it("deleted monitors don't count toward the limit", async () => {
    const g = await guest();
    await seed(g.id, 3);
    await ownerDb().query(`UPDATE monitors SET deleted_at = now() WHERE user_id = $1`, [g.id]);
    expect((await create(g)).status).toBe(201);
  });

  it("tenant isolation", async () => {
    const a = await member();
    const b = await member();
    const id = (await create(a)).body.monitor.id;
    const as = (r: ReturnType<typeof b.c.get>) => r.set("Cookie", b.cookie);
    const responses = await Promise.all([
      as(b.c.get(`/api/v2/monitors/${id}`)),
      as(b.c.patch(`/api/v2/monitors/${id}`)).send({ name: "mine" }),
      as(b.c.post(`/api/v2/monitors/${id}/pause`)),
      as(b.c.post(`/api/v2/monitors/${id}/resume`)),
      as(b.c.delete(`/api/v2/monitors/${id}`)),
      as(b.c.get(`/api/v2/monitors/${id}/rounds`)),
      as(b.c.get(`/api/v2/monitors/${id}/latency`)),
      as(b.c.get(`/api/v2/monitors/${id}/checks`)),
    ]);
    for (const r of responses) expect(r.status).toBe(404);
    expect((await as(b.c.get("/api/v2/monitors"))).body.monitors).toEqual([]);
    const { rows } = await ownerDb().query(`SELECT name, paused_at, deleted_at FROM monitors WHERE id = $1`, [id]);
    expect(rows[0]).toEqual({ name: "Site", paused_at: null, deleted_at: null });
  });

  it("unauthenticated is 401, a malformed id is 404", async () => {
    expect((await client(t.app).get("/api/v2/monitors")).status).toBe(401);
    const s = await member();
    expect((await s.c.get("/api/v2/monitors/not-a-uuid").set("Cookie", s.cookie)).status).toBe(404);
  });

  it("events", async () => {
    const sub = new Redis(env.redisUrl!);
    const got: { monitorId: string; op: MonitorEvent_Op }[] = [];
    sub.on("message", (_ch, msg) => {
      const e = fromJsonString(MonitorEventSchema, msg);
      got.push({ monitorId: e.monitorId, op: e.op });
    });
    await sub.subscribe(MONITOR_EVENTS_CHANNEL);
    try {
      const s = await member();
      const id = (await create(s)).body.monitor.id;
      const at = (p: string) => `/api/v2/monitors/${id}${p}`;
      expect((await s.c.patch(at("")).set("Cookie", s.cookie).send({ name: "x" })).status).toBe(200);
      expect((await s.c.post(at("/pause")).set("Cookie", s.cookie)).body.monitor.pausedAt).not.toBeNull();
      expect((await s.c.post(at("/resume")).set("Cookie", s.cookie)).body.monitor.pausedAt).toBeNull();
      expect((await s.c.delete(at("")).set("Cookie", s.cookie)).status).toBe(204);
      expect((await s.c.get(at("")).set("Cookie", s.cookie)).status).toBe(404);
      await vi.waitFor(() => expect(got.filter((e) => e.monitorId === id)).toHaveLength(5));
      expect(got.filter((e) => e.monitorId === id).map((e) => e.op)).toEqual([
        MonitorEvent_Op.CREATED, MonitorEvent_Op.UPDATED, MonitorEvent_Op.PAUSED, MonitorEvent_Op.UPDATED, MonitorEvent_Op.DELETED,
      ]);
    } finally {
      sub.disconnect();
    }
  });

  it("monitor events carry the request's trace id", async () => {
    const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
    const SPAN = "00f067aa0ba902b7";
    const sub = new Redis(env.redisUrl!);
    const got: { monitorId: string; traceparent: string }[] = [];
    sub.on("message", (_ch, msg) => {
      const e = fromJsonString(MonitorEventSchema, msg);
      got.push({ monitorId: e.monitorId, traceparent: e.traceparent });
    });
    await sub.subscribe(MONITOR_EVENTS_CHANNEL);
    try {
      const s = await member();
      const res = await create(s).set("traceparent", `00-${TRACE}-${SPAN}-01`);
      expect(res.status).toBe(201);
      const id = res.body.monitor.id;
      await vi.waitFor(() => expect(got.find((e) => e.monitorId === id)).toBeDefined());
      const tc = parseTraceparent(got.find((e) => e.monitorId === id)!.traceparent)!;
      expect(tc.traceId).toBe(TRACE);
      expect(tc.spanId).not.toBe(SPAN);
    } finally {
      sub.disconnect();
    }
  });

  it("create and update refuse a denied host", async () => {
    const d = await makeApp({ KA_TARGET_DENYLIST: "denied.test", KA_MAX_MONITORS_TOTAL: "100000000" });
    try {
      const c = client(d.app);
      const { cookie } = await signUp(t.app, "deny");
      const post = (target: string) =>
        c.post("/api/v2/monitors").set("Cookie", cookie).send({ type: "HTTP", name: "Site", target });
      const denied = await post("https://x.denied.test/");
      expect(denied.status).toBe(400);
      expect(denied.body.error.code).toBe("TARGET_DENIED");
      const ok = await post("https://example.com/");
      expect(ok.status).toBe(201);
      const at = `/api/v2/monitors/${ok.body.monitor.id}`;
      const patched = await c.patch(at).set("Cookie", cookie).send({ target: "https://x.denied.test/" });
      expect(patched.status).toBe(400);
      expect(patched.body.error.code).toBe("TARGET_DENIED");
      expect((await c.patch(at).set("Cookie", cookie).send({ target: "https://example.org/" })).status).toBe(200);
    } finally {
      await d.close();
    }
  });

  it("create works while Redis is down", async () => {
    const down = await makeApp({ REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0`, KA_MAX_MONITORS_TOTAL: "100000000" });
    try {
      const c = client(down.app);
      // Signing up needs Redis (the confirmation send limit fails closed), so the member is made beforehand.
      const { cookie } = await signUp(t.app, "nored");
      const res = await c.post("/api/v2/monitors").set("Cookie", cookie)
        .send({ type: "HTTP", name: "Site", target: "https://example.com/" });
      expect(res.status).toBe(201);
      // The lost OP_CREATED is repaired by the scheduler's 5-minute re-sync (D9), which reads the row.
      const { rows } = await ownerDb().query(`SELECT config_version FROM monitors WHERE id = $1`, [res.body.monitor.id]);
      expect(rows[0].config_version).toBe(1);
    } finally {
      await down.close();
    }
  });

  it("headers survive a PATCH without headers, and are replaced by one with", async () => {
    const s = await member();
    const id = (await create(s, { headers: { Authorization: SECRET } })).body.monitor.id;
    const p1 = await s.c.patch(`/api/v2/monitors/${id}`).set("Cookie", s.cookie).send({ name: "New", intervalS: 120 });
    expect(p1.status).toBe(200);
    expect(p1.body.monitor).toMatchObject({ name: "New", intervalS: 120, headerNames: ["Authorization"], configVersion: 2 });
    const read = async () => {
      const { rows } = await ownerDb().query(`SELECT headers_enc, enc_key_id FROM monitors WHERE id = $1`, [id]);
      return rows[0].headers_enc
        ? JSON.parse(decrypt(t.deps.config.encKeys, rows[0].enc_key_id, rows[0].headers_enc, AAD_MONITOR_HEADERS).toString())
        : null;
    };
    expect(await read()).toEqual({ Authorization: SECRET });
    const p2 = await s.c.patch(`/api/v2/monitors/${id}`).set("Cookie", s.cookie).send({ headers: { "X-Other": "1" } });
    expect(p2.body.monitor.headerNames).toEqual(["X-Other"]);
    expect(await read()).toEqual({ "X-Other": "1" });
    const p3 = await s.c.patch(`/api/v2/monitors/${id}`).set("Cookie", s.cookie).send({ headers: {} });
    expect(p3.body.monitor.headerNames).toEqual([]);
    expect(await read()).toBeNull();
    expect((await s.c.patch(`/api/v2/monitors/${id}`).set("Cookie", s.cookie).send({ type: "KEYWORD" })).status).toBe(400);
    expect((await s.c.patch(`/api/v2/monitors/${id}`).set("Cookie", s.cookie).send({ body: "x" })).status).toBe(400);
  });

  it("detail, rounds, latency and checks", async () => {
    const s = await member();
    const id = (await create(s, { regions: ["fra", "iad"] })).body.monitor.id;
    const db = ownerDb();
    // Three results in the last hour; times aligned to whole minutes so latency buckets are predictable.
    const { rows: [{ t0 }] } = await db.query(`SELECT date_trunc('minute', now()) - INTERVAL '10 minutes' AS t0`);
    const t1 = new Date(t0.getTime() + 60_000);
    const insert = (at: Date, region: string, ok: boolean, total: number | null) =>
      db.query(
        `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok,
           status_code, error_class, dns_ms, connect_ms, tls_ms, ttfb_ms, total_ms, resolved_ip)
         VALUES ($1, $2, $3, 'PROBE', 'aws:test', $1, $1, $4, $5, $6, 5, 10, 20, 40, $7, '93.184.215.14')`,
        [at, id, region, ok, ok ? 200 : 503, ok ? null : "HTTP_STATUS", total],
      );
    await insert(t0, "fra", true, 100);
    await insert(t0, "iad", true, 200);
    await insert(t1, "fra", false, 300);
    for (const at of [t0, t1]) {
      await db.query(
        `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at, verdict,
           reporting, failures, closed_at, close_reason)
         VALUES ($1, $2, '{fra,iad}', 2, $1, $1::timestamptz + INTERVAL '40 seconds', 'UP', 2, 0, $1::timestamptz + INTERVAL '5 seconds', 'ALL_REPORTED')`,
        [at, id],
      );
    }
    await db.query(
      `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at)
       VALUES ($1::timestamptz + INTERVAL '2 minutes', $2, '{fra,iad}', 2, now() + INTERVAL '1 hour')`,
      [t0, id],
    );
    await db.query(
      `INSERT INTO monitor_state (monitor_id, verdict, verdict_since, region_status) VALUES ($1, 'UP', $2, '{"fra": {"ok": true, "ms": 100}}')`,
      [id, t0],
    );
    await db.query(`CALL refresh_continuous_aggregate('latency_1m', $1::timestamptz - INTERVAL '1 minute', now())`, [t0]);

    const get = (p: string) => s.c.get(`/api/v2/monitors/${id}${p}`).set("Cookie", s.cookie);

    const detail = (await get("")).body.monitor;
    expect(detail.state).toEqual({ verdict: "UP", verdictSince: t0.toISOString(), regionStatus: { fra: { ok: true, ms: 100 } } });
    expect(detail.latest).toEqual([
      expect.objectContaining({
        region: "fra", scheduledAt: t1.toISOString(), ok: false, statusCode: 503, errorClass: "HTTP_STATUS",
        dnsMs: 5, connectMs: 10, tlsMs: 20, ttfbMs: 40, totalMs: 300, resolvedIp: "93.184.215.14", source: "PROBE",
      }),
      expect.objectContaining({ region: "iad", scheduledAt: t0.toISOString(), ok: true, totalMs: 200 }),
    ]);

    const list = (await s.c.get("/api/v2/monitors").set("Cookie", s.cookie)).body.monitors;
    expect(list[0].state.verdict).toBe("UP");

    const rounds = (await get("/rounds?limit=1")).body.rounds;
    expect(rounds).toEqual([
      {
        scheduledAt: t1.toISOString(), expectedRegions: ["fra", "iad"], quorum: 2, verdict: "UP", reporting: 2,
        failures: 0, closedAt: new Date(t1.getTime() + 5000).toISOString(), closeReason: "ALL_REPORTED",
        errorClass: null, // one per region here, so the round has none
      },
    ]);
    expect((await get("/rounds")).body.rounds).toHaveLength(2);
    expect((await get("/rounds?limit=0")).status).toBe(400);

    const lat = (await get("/latency?hours=1")).body.latency;
    expect(lat).toHaveLength(2); // the failed check is not in latency_1m
    expect(lat[0]).toMatchObject({ bucket: t0.toISOString(), region: "fra" });
    expect(lat[0].p50).toBeCloseTo(100, -1);
    expect(lat[1]).toMatchObject({ bucket: t0.toISOString(), region: "iad" });
    expect(lat[1].p95).toBeCloseTo(200, -1);
    expect((await get("/latency?hours=49")).status).toBe(400);

    // Every monitor's recent rounds in one call, oldest first; the open round is left out, a silent region is null.
    const history = async (cookie: string, q = "") => (await s.c.get(`/api/v2/monitors/history${q}`).set("Cookie", cookie)).body.history;
    expect(await history(s.cookie)).toEqual({
      [id]: [
        { scheduledAt: t0.toISOString(), verdict: "UP", regions: { fra: true, iad: true } },
        { scheduledAt: t1.toISOString(), verdict: "UP", regions: { fra: false, iad: null } },
      ],
    });
    expect((await history(s.cookie, "?rounds=1"))[id].map((r: { scheduledAt: string }) => r.scheduledAt)).toEqual([t1.toISOString()]);
    expect((await s.c.get("/api/v2/monitors/history?rounds=0").set("Cookie", s.cookie)).status).toBe(400);
    expect(await history((await member()).cookie)).toEqual({});
    expect((await client(t.app).get("/api/v2/monitors/history")).status).toBe(401);

    const checks = (await get("/checks?minutes=60")).body.checks;
    expect(checks).toEqual([
      { scheduledAt: t0.toISOString(), region: "fra", ok: true, errorClass: null, dnsMs: 5, connectMs: 10, tlsMs: 20, ttfbMs: 40, totalMs: 100, isAnomaly: false, isColdStart: false },
      { scheduledAt: t0.toISOString(), region: "iad", ok: true, errorClass: null, dnsMs: 5, connectMs: 10, tlsMs: 20, ttfbMs: 40, totalMs: 200, isAnomaly: false, isColdStart: false },
      { scheduledAt: t1.toISOString(), region: "fra", ok: false, errorClass: "HTTP_STATUS", dnsMs: 5, connectMs: 10, tlsMs: 20, ttfbMs: 40, totalMs: 300, isAnomaly: false, isColdStart: false },
    ]);
    expect((await get("/checks?minutes=5")).body.checks).toEqual([]);
  });

  it("tlsWarnDays is saved, returned and announced", async () => {
    const s = await member();
    const made = await create(s);
    expect(made.body.monitor).toMatchObject({ tlsWarnDays: 14, tls: null });
    expect((await create(s, { tlsWarnDays: 30 })).body.monitor.tlsWarnDays).toBe(30);
    expect((await create(s, { tlsWarnDays: 91 })).status).toBe(400);

    const id = made.body.monitor.id as string;
    const sub = new Redis(env.redisUrl!);
    const ops: MonitorEvent_Op[] = [];
    sub.on("message", (_ch, msg) => {
      const e = fromJsonString(MonitorEventSchema, msg);
      if (e.monitorId === id) ops.push(e.op);
    });
    await sub.subscribe(MONITOR_EVENTS_CHANNEL);
    try {
      const url = `/api/v2/monitors/${id}`;
      const res = await s.c.patch(url).set("Cookie", s.cookie).send({ tlsWarnDays: 7 });
      expect(res.status).toBe(200);
      expect(res.body.monitor).toMatchObject({ tlsWarnDays: 7, configVersion: 2 });
      expect((await s.c.patch(url).set("Cookie", s.cookie).send({ tlsWarnDays: 0 })).status).toBe(400);
      await vi.waitFor(() => expect(ops).toEqual([MonitorEvent_Op.UPDATED]));
    } finally {
      sub.disconnect();
    }
    const { rows } = await ownerDb().query("SELECT tls_warn_days FROM monitors WHERE id = $1", [id]);
    expect(rows[0].tls_warn_days).toBe(7);
  });

  it("the monitor shows its certificate", async () => {
    const s = await member();
    const id = (await create(s)).body.monitor.id as string;
    const url = `/api/v2/monitors/${id}`;
    const tls = async () => (await s.c.get(url).set("Cookie", s.cookie)).body.monitor.tls;
    const OLD = "2027-01-05T10:12:00.000Z";
    const NEW = "2027-03-01T08:00:00.000Z";
    /** A check that started just now, after the monitor's last change. */
    const check = (notAfter: string | null) =>
      ownerDb().query(
        `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, error_class, tls_not_after)
         VALUES (clock_timestamp(), $1, 'fra', 'PROBE', 'aws:test', now(), now(), $2, $3, $4)`,
        [id, notAfter != null, notAfter == null ? "CONNECT_TIMEOUT" : null, notAfter]);

    expect(await tls()).toBeNull();
    await ownerDb().query("INSERT INTO monitor_state (monitor_id, verdict, tls_not_after, tls_issuer) VALUES ($1, 'UP', $2, 'R11')", [id, OLD]);
    await check(OLD);
    expect(await tls()).toEqual({ notAfter: OLD, issuer: "R11" });
    await check(null); // an outage doesn't hide it
    expect(await tls()).toEqual({ notAfter: OLD, issuer: "R11" });

    // Another host: the stored certificate is the old host's until a check sees the new one.
    const moved = await s.c.patch(url).set("Cookie", s.cookie).send({ target: "https://other.example.com/" });
    expect(moved.status).toBe(200);
    expect(moved.body.monitor.tls).toBeNull();
    await check(null);
    expect(await tls()).toBeNull();
    await ownerDb().query("UPDATE monitor_state SET tls_not_after = $2, tls_issuer = NULL WHERE monitor_id = $1", [id, NEW]);
    await check(NEW);
    expect(await tls()).toEqual({ notAfter: NEW, issuer: null });

    // http:// has no certificate, even with an old value stored and seen.
    await s.c.patch(url).set("Cookie", s.cookie).send({ target: "http://example.com/" });
    await check(NEW);
    expect(await tls()).toBeNull();
  });

  // TCP and TLS monitors need the switch (D105), so they get an app of their own.
  it("services are saved, kept, replaced and cleared without a new config version", async () => {
    const s = await member();
    const res = await create(s, { services: ["web", "api"] });
    expect(res.status).toBe(201);
    expect(res.body.monitor.services).toEqual(["api", "web"]);
    const id = res.body.monitor.id as string;
    const url = `/api/v2/monitors/${id}`;
    const patch = (body: object) => s.c.patch(url).set("Cookie", s.cookie).send(body);
    const read = async () => (await s.c.get(url).set("Cookie", s.cookie)).body.monitor;
    const links = async () =>
      (await ownerDb().query("SELECT service FROM monitor_deploy_links WHERE monitor_id = $1 ORDER BY service", [id])).rows.map((r) => r.service);
    expect((await read()).services).toEqual(["api", "web"]);

    const { updatedAt } = await read();
    const sub = new Redis(env.redisUrl!);
    const got: string[] = [];
    sub.on("message", (_ch, msg) => {
      const e = fromJsonString(MonitorEventSchema, msg);
      if (e.monitorId === id) got.push(MonitorEvent_Op[e.op]);
    });
    await sub.subscribe(MONITOR_EVENTS_CHANNEL);
    try {
      const swapped = await patch({ services: ["worker"] });
      expect(swapped.status).toBe(200);
      expect(swapped.body.monitor).toMatchObject({ services: ["worker"], configVersion: 1, updatedAt });
      const renamed = await patch({ name: "Renamed" });
      expect(renamed.body.monitor).toMatchObject({ name: "Renamed", services: ["worker"], configVersion: 2 });
      const both = await patch({ name: "Again", services: ["api"] });
      expect(both.body.monitor).toMatchObject({ name: "Again", services: ["api"], configVersion: 3 });
      // Only the two changes that the scheduler has to know.
      await vi.waitFor(() => expect(got).toEqual(["UPDATED", "UPDATED"]));
    } finally {
      sub.disconnect();
    }

    for (const services of [["a", "b", "c", "d", "e", "f"], ["api", "api"], ["my api"]]) {
      const bad = await patch({ name: "Not saved", services });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect(await read()).toMatchObject({ name: "Again", services: ["api"] });

    // Parallel changes: one list wins, they don't mix.
    const lists = [["a", "b"], ["b", "c"], ["c", "d"], ["d", "a"]];
    for (const r of await Promise.all(lists.map((services) => patch({ services })))) expect(r.status).toBe(200);
    expect(lists.map((l) => [...l].sort())).toContainEqual(await links());

    expect((await patch({ services: [] })).body.monitor.services).toEqual([]);
    expect(await links()).toEqual([]);

    const other = await member();
    const theirs = await other.c.patch(url).set("Cookie", other.cookie).send({ services: ["api"] });
    expect(theirs.status).toBe(404);
    expect(await links()).toEqual([]);
  });

  describe("ports and certificates", () => {
    let on: TestApp;
    beforeAll(async () => {
      on = await makeApp({ KA_PORT_CHECKS: "on", KA_TARGET_DENYLIST: "denied.test", KA_MAX_MONITORS_TOTAL: "100000000" });
    });
    afterAll(async () => {
      await on?.close();
    });
    const via = (app: TestApp, s: Session) => {
      const c = client(app.app);
      return {
        create: (type: string, target: string, body: object = {}) =>
          c.post("/api/v2/monitors").set("Cookie", s.cookie).send({ type, name: "Port", target, ...body }),
        patch: (id: string, body: object) => c.patch(`/api/v2/monitors/${id}`).set("Cookie", s.cookie).send(body),
        get: (id: string) => c.get(`/api/v2/monitors/${id}`).set("Cookie", s.cookie),
        post: (id: string, action: string) => c.post(`/api/v2/monitors/${id}/${action}`).set("Cookie", s.cookie),
      };
    };
    const counted = async (s: Session) => (await on.deps.redis.smembers(targetDayKey(s.id, new Date()))).sort();
    /** Fills the user's day up to n pairs. */
    const fill = (s: Session, n: number) =>
      on.deps.redis.sadd(targetDayKey(s.id, new Date()), ...Array.from({ length: n }, (_, i) => `filled.example.com:${i + 1}`));
    const code = (res: { status: number; body: { error?: { code?: string } } }) => [res.status, res.body.error?.code];

    it("create, read and edit", async () => {
      const s = await member();
      const a = via(on, s);
      const tcp = await a.create("TCP", "DB.example.com.:5432", { tags: ["db"] });
      expect(tcp.status).toBe(201);
      expect(tcp.body.monitor).toMatchObject({
        type: "TCP", target: "db.example.com:5432", tags: ["db"], timeoutMs: 10000, intervalS: 60, regions: ["fra", "iad", "sin"], tls: null,
      });
      const tls = await a.create("TLS", "mail.example.com", { tlsWarnDays: 30 });
      expect(tls.body.monitor).toMatchObject({ type: "TLS", target: "mail.example.com:443", tlsWarnDays: 30 });
      const { rows } = await ownerDb().query(`SELECT type::text, target FROM monitors WHERE user_id = $1 ORDER BY created_at`, [s.id]);
      expect(rows).toEqual([{ type: "TCP", target: "db.example.com:5432" }, { type: "TLS", target: "mail.example.com:443" }]);

      const id = tcp.body.monitor.id as string;
      const edited = await a.patch(id, { name: "Database", target: "db.example.com:5433", timeoutMs: 5000 });
      expect(edited.status).toBe(200);
      expect(edited.body.monitor).toMatchObject({ name: "Database", target: "db.example.com:5433", timeoutMs: 5000, configVersion: 2 });
      for (const body of [{ type: "HTTP" }, { method: "GET" }, { headers: {} }, { maxLatencyMs: 100 }, { tlsWarnDays: 7 }, { target: "https://example.com/" }]) {
        expect(code(await a.patch(id, body)), JSON.stringify(body)).toEqual([400, "VALIDATION_FAILED"]);
      }
      expect((await a.patch(tls.body.monitor.id, { tlsWarnDays: 7 })).body.monitor.tlsWarnDays).toBe(7);
      const http = await a.create("HTTP", "https://example.com/");
      expect(code(await a.patch(http.body.monitor.id, { target: "example.com:443" }))).toEqual([400, "VALIDATION_FAILED"]);
      // Another user's monitor is a 404, whatever its type.
      expect((await via(on, await member()).patch(id, { name: "mine" })).status).toBe(404);
    });

    it("a TLS monitor shows its certificate, also for a host called http", async () => {
      const s = await member();
      const id = (await via(on, s).create("TLS", "http:443")).body.monitor.id as string;
      const END = "2027-01-05T10:12:00.000Z";
      await ownerDb().query("INSERT INTO monitor_state (monitor_id, verdict, tls_not_after, tls_issuer) VALUES ($1, 'UP', $2, 'R11')", [id, END]);
      await ownerDb().query(
        `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, tls_not_after)
         VALUES (clock_timestamp(), $1, 'fra', 'PROBE', 'aws:test', now(), now(), true, $2)`, [id, END]);
      expect((await via(on, s).get(id)).body.monitor.tls).toEqual({ notAfter: END, issuer: "R11" });
    });

    it("host:port targets pass the deny list", async () => {
      const a = via(on, await member());
      const ids = {
        HTTP: (await a.create("HTTP", "https://example.com/")).body.monitor.id as string,
        TCP: (await a.create("TCP", "example.com:443")).body.monitor.id as string,
        TLS: (await a.create("TLS", "example.com:443")).body.monitor.id as string,
      };
      for (const host of ["denied.test", "x.denied.test", "DENIED.Test."]) {
        for (const [type, target] of [["HTTP", `https://${host}/`], ["TCP", `${host}:443`], ["TLS", host === "denied.test" ? host : `${host}:993`]] as const) {
          expect(code(await a.create(type, target)), `${type} ${target}`).toEqual([400, "TARGET_DENIED"]);
          expect(code(await a.patch(ids[type], { target })), `${type} ${target}`).toEqual([400, "TARGET_DENIED"]);
        }
      }
    });

    it("refuses private hosts and port 25", async () => {
      const s = await member();
      const a = via(on, s);
      const tcp = (await a.create("TCP", "example.com:443")).body.monitor.id as string;
      const http = (await a.create("HTTP", "https://example.com/")).body.monitor.id as string;
      for (const host of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "[::1]", "[::ffff:10.0.0.1]", "localhost", "evil.test", "mixed.test"]) {
        expect(code(await a.create("TCP", `${host}:5432`)), host).toEqual([400, "UNSAFE_TARGET"]);
        expect(code(await a.create("TLS", `${host}:443`)), host).toEqual([400, "UNSAFE_TARGET"]);
        expect(code(await a.patch(tcp, { target: `${host}:5432` })), host).toEqual([400, "UNSAFE_TARGET"]);
      }
      for (const [type, target] of [["TCP", "example.com:25"], ["TLS", "example.com:25"], ["HTTP", "http://example.com:25/"]] as const) {
        expect(code(await a.create(type, target)), type).toEqual([400, "PORT_NOT_ALLOWED"]);
      }
      expect(code(await a.patch(tcp, { target: "example.com:25" }))).toEqual([400, "PORT_NOT_ALLOWED"]);
      expect(code(await a.patch(http, { target: "https://example.com:25/" }))).toEqual([400, "PORT_NOT_ALLOWED"]);
      for (const target of ["2130706433:80", "0177.0.0.1:80", "127.1:80", "u:p@example.com:80", "example.com:80/x", "2001:db8::1:443", "example.com:0"]) {
        expect(code(await a.create("TCP", target)), target).toEqual([400, "VALIDATION_FAILED"]);
      }
      expect(await counted(s)).toEqual(["example.com:443"]);
    });

    it("the 51st new target today is refused", async () => {
      const s = await member();
      const a = via(on, s);
      const id = (await a.create("TCP", "example.com:5432")).body.monitor.id as string;
      expect(await counted(s)).toEqual(["example.com:5432"]);
      expect(await on.deps.redis.ttl(targetDayKey(s.id, new Date()))).toBeGreaterThan(47 * 3600);
      await fill(s, 48);
      expect((await a.patch(id, { target: "example.com:5433" })).status).toBe(200); // the 50th
      expect((await a.patch(id, { name: "Renamed" })).status).toBe(200);
      expect(code(await a.patch(id, { target: "example.com:5434" }))).toEqual([429, "TARGET_DAILY_LIMIT"]);
      for (const [type, target] of [["TCP", "example.com:1"], ["TLS", "example.com:2"], ["HTTP", "http://example.com:3/"]] as const) {
        expect(code(await a.create(type, target)), type).toEqual([429, "TARGET_DAILY_LIMIT"]);
      }
      expect(await counted(s)).toHaveLength(50);
      // Pairs of today, and pairs a monitor uses, are free.
      expect((await a.create("HTTP", "http://example.com:5432/")).status).toBe(201);
      await ownerDb().query(`INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'old', 'https://old.example.com/')`, [s.id]);
      expect((await a.create("TLS", "old.example.com")).status).toBe(201);
      expect(await counted(s)).toHaveLength(50);
    });

    it("parallel requests can't pass the daily limit", async () => {
      const s = await member();
      await fill(s, 47);
      const a = via(on, s);
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => a.create("TCP", `example.com:${7000 + i}`)));
      expect(results.filter((r) => r.status === 201)).toHaveLength(3);
      expect(results.filter((r) => r.status === 429)).toHaveLength(5);
      expect(await counted(s)).toHaveLength(50);
    });

    it("a create refused by the monitor limit doesn't count", async () => {
      const s = await member();
      await seed(s.id, 20);
      expect(code(await via(on, s).create("TCP", "example.com:5432"))).toEqual([409, "LIMIT_REACHED"]);
      expect(await counted(s)).toEqual([]);
    });

    it("guests can't create TCP or TLS monitors", async () => {
      const g = await guest();
      const a = via(on, g);
      expect(code(await a.create("TCP", "example.com:5432"))).toEqual([403, "GUEST_NOT_ALLOWED"]);
      expect(code(await a.create("TLS", "example.com"))).toEqual([403, "GUEST_NOT_ALLOWED"]);
      // Nor turn another monitor into one.
      const id = (await a.create("HTTP", "https://example.com/")).body.monitor.id as string;
      expect((await a.patch(id, { type: "TCP", target: "example.com:5432" })).status).toBe(400);
      expect((await a.patch(id, { target: "example.com:5432" })).status).toBe(400);
      // The row decides, not the token: a member's token of a user who is a guest now.
      const m = await member();
      await ownerDb().query(`UPDATE users SET is_guest = true, email = NULL, password_hash = NULL, guest_expires_at = now() + interval '1 day' WHERE id = $1`, [m.id]);
      expect(code(await via(on, m).create("TCP", "example.com:5432"))).toEqual([403, "GUEST_NOT_ALLOWED"]);
    });

    it("without the switch both types are refused", async () => {
      const s = await member();
      const id = (await via(on, s).create("TCP", "example.com:5432")).body.monitor.id as string;
      const off = via(t, s);
      expect(code(await off.create("TCP", "example.com:5432"))).toEqual([403, "TYPE_NOT_AVAILABLE"]);
      expect(code(await off.create("TLS", "example.com:443"))).toEqual([403, "TYPE_NOT_AVAILABLE"]);
      // One that exists can't get a new target. Everything else about it still works.
      expect(code(await off.patch(id, { target: "example.com:5433" }))).toEqual([403, "TYPE_NOT_AVAILABLE"]);
      expect((await off.patch(id, { name: "Renamed", target: "example.com:5432" })).status).toBe(200);
      expect((await off.post(id, "pause")).status).toBe(200);
      expect((await off.post(id, "resume")).status).toBe(200);
    });

    it("Redis down: a TCP target is refused, an HTTP target isn't", async () => {
      const down = await makeApp({ KA_PORT_CHECKS: "on", REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0`, KA_MAX_MONITORS_TOTAL: "100000000" });
      try {
        const a = via(down, await member());
        expect(code(await a.create("TCP", "example.com:5432"))).toEqual([503, "TRY_LATER"]);
        expect(code(await a.create("TLS", "example.com"))).toEqual([503, "TRY_LATER"]);
        expect((await a.create("HTTP", "https://example.com/")).status).toBe(201);
      } finally {
        await down.close();
      }
    });
  });
});
