import { randomBytes, randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp, type Deps } from "../../src/app.js";
import { ASSETS } from "../../src/status/assets.js";
import { loadPublicPage } from "../../src/status/public.js";
import { CLOSED_PORT, closeOwnerDb, makeApp, ownerDb, seedIncident, type Session, signUp, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

const BASE = "/api/v2/status-pages";
const STATUS_URL = "https://status.example.org";
const newSlug = () => `t-${randomUUID().slice(0, 13)}`;

describeDb("the public status page", () => {
  let t: TestApp;
  let s: Session; // the owner of most pages; makes at most two at a time
  beforeAll(async () => {
    t = await makeApp({ KA_STATUS_URL: STATUS_URL });
    s = await signUp(t.app, "public");
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const db = () => ownerDb();
  const visit = (slug: string, app: Express = t.app) => request(app).get(`/s/${slug}`);
  const patch = (o: Session, id: string, body: object) => o.c.patch(`${BASE}/${id}`).set("Cookie", o.cookie).send(body);
  const put = (o: Session, id: string, monitors: object[]) => o.c.put(`${BASE}/${id}/monitors`).set("Cookie", o.cookie).send({ monitors });

  /** A page of this owner with these monitors. */
  const makePage = async (monitors: { monitorId: string; displayName: string }[], o: Session, published = true) => {
    const slug = newSlug();
    const made = await o.c.post(BASE).set("Cookie", o.cookie).send({ title: "Acme", slug });
    if (made.status !== 201) throw new Error(`create: ${made.status} ${JSON.stringify(made.body)}`);
    const id = made.body.statusPage.id as string;
    expect((await put(o, id, monitors)).status).toBe(200);
    if (published) expect((await patch(o, id, { published: true })).status).toBe(200);
    return { id, slug };
  };
  const monitor = async (userId: string, intervalS = 60) =>
    (await db().query(
      `INSERT INTO monitors (user_id, type, name, target, interval_s) VALUES ($1, 'HTTP', 'private', 'https://example.com', $2) RETURNING id`,
      [userId, intervalS],
    )).rows[0].id as string;
  const cron = async (userId: string, schedule: { period?: number; cron?: string; nextDue?: string }) => {
    const { rows } = await db().query(
      `INSERT INTO monitors (user_id, type, name, target, regions) VALUES ($1, 'HEARTBEAT', 'private', NULL, '{}') RETURNING id`, [userId]);
    await db().query(
      `INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s, cron_expr, grace_s, next_due_at)
       VALUES ($1, $2, 'abcdef', $3, $4, 300, now() + $5::interval)`,
      [rows[0].id, randomBytes(32), schedule.period ?? null, schedule.cron ?? null, schedule.nextDue ?? null]);
    return rows[0].id as string;
  };
  type Verdict = "UP" | "DEGRADED" | "DOWN" | "UNKNOWN";
  /** A closed round at a time given in SQL. */
  const round = (id: string, at: string, verdict: Verdict, regions = "{fra,iad,sin}") =>
    db().query(
      `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, verdict, reporting, failures, closed_at, close_reason)
       SELECT at, $1, $2::text[], 1, at, $3::verdict, 1, CASE WHEN $3 = 'DOWN' THEN 1 ELSE 0 END, at, 'ALL_REPORTED'::round_close_reason FROM (SELECT ${at} AS at) x`,
      [id, regions, verdict]);
  const today = "date_trunc('day', now(), 'UTC')";
  const load = async (slug: string) => (await loadPublicPage(t.deps, slug))!;

  it("a status page contains no internal field", async () => {
    const o = await signUp(t.app, "leak-owner");
    const { monitorId, incidentId } = await seedIncident(o.id, { name: "leak-name" });
    const cronId = await cron(o.id, { period: 3600 });
    await db().query(
      `UPDATE monitors SET target = 'https://leak-host.example.com/leak-path?key=leak-query', tags = '{leak-tag}', body = 'leak-body',
         headers_enc = 'leak-header'::bytea, keyword = 'leak-keyword', keyword_mode = 'CONTAINS' WHERE id = $1`, [monitorId]);
    const group = (await db().query(
      "INSERT INTO incident_groups (user_id, cause_summary) VALUES ($1, 'leak-cause') RETURNING id", [o.id])).rows[0].id;
    await db().query(
      `UPDATE incidents SET error_class = 'leak-class', summary = 'leak-summary', failing_regions = '{leak-region}', group_id = $2 WHERE id = $1`,
      [incidentId, group]);
    await db().query(
      `INSERT INTO incident_events (incident_id, kind, actor_user_id, is_public, data) VALUES
         ($1, 'STATUS_UPDATE', $2, true, '{"body": "We are looking into it.", "note": "leak-extra"}'),
         ($1, 'STATUS_UPDATE', $2, false, '{"body": "leak-not-public"}'),
         ($1, 'OPENED', NULL, true, '{"body": "leak-other-kind", "summary": "leak-event"}')`, [incidentId, o.id]);
    await db().query(
      `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, status_code, error_class, error_detail)
       VALUES (now(), $1, 'leak-region', 'PROBE', 'leak-probe', now(), now(), false, 503, 'leak-class', 'leak-detail')`, [monitorId]);
    await round(monitorId, "now() - INTERVAL '10 seconds'", "DOWN", "{leak-region}");
    await round(cronId, "now() - INTERVAL '10 seconds'", "UP", "{hb}");
    const p = await makePage([{ monitorId, displayName: "Website" }, { monitorId: cronId, displayName: "Invoices" }], o);

    const res = await visit(p.slug);
    expect(res.status).toBe(200);
    for (const shown of ["Acme", "Website</bdi> is unavailable since", "Invoices", "We are looking into it."]) expect(res.text).toContain(shown);
    const all = `${res.text}\n${JSON.stringify(res.headers)}`.toLowerCase();
    for (const secret of ["leak", "example.com", "example.io", o.id, monitorId, cronId, incidentId, group, p.id]) {
      expect(all, secret).not.toContain(secret.toLowerCase());
    }
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers.vary).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("public, max-age=30, stale-while-revalidate=30, stale-if-error=86400");
  });

  it("unpublished equals unknown, and unpublishing answers 404 with a short cache time", async () => {
    const o = await signUp(t.app, "public");
    const p = await makePage([], o, false);
    const answer = async (slug: string) => {
      const { status, text, headers: { date: _date, ...headers } } = await visit(slug);
      return { status, text, headers };
    };
    const unknown = await answer(newSlug());
    expect(unknown.status).toBe(404);
    expect(unknown.headers["cache-control"]).toBe("public, max-age=10");
    expect(await answer(p.slug)).toEqual(unknown);

    // Every change shows at once, although each answer before it was stored.
    await patch(o, p.id, { published: true });
    const first = await visit(p.slug);
    expect(first.status).toBe(200);
    expect(first.text).toContain("This page has no services yet");
    await patch(o, p.id, { title: "Acme Shop" });
    expect((await visit(p.slug)).text).toContain("Acme Shop");
    await patch(o, p.id, { published: false });
    expect(await answer(p.slug)).toEqual(unknown);
    await patch(o, p.id, { published: true });
    expect((await visit(p.slug)).status).toBe(200);
    const moved = newSlug();
    expect((await visit(moved)).status).toBe(404);
    expect((await patch(o, p.id, { slug: moved })).status).toBe(200);
    expect((await visit(moved)).status).toBe(200);
    expect(await answer(p.slug)).toEqual(unknown);
    expect((await o.c.delete(`${BASE}/${p.id}`).set("Cookie", o.cookie)).status).toBe(204);
    expect(await answer(moved)).toEqual(unknown);
  });

  it("changes to monitors and public updates show at once", async () => {
    const o = await signUp(t.app, "public");
    const { monitorId: a, incidentId } = await seedIncident(o.id);
    const b = await monitor(o.id);
    await round(a, "now() - INTERVAL '10 seconds'", "DOWN");
    await round(b, "now() - INTERVAL '10 seconds'", "UP");
    const p = await makePage([{ monitorId: a, displayName: "Website" }], o);
    const html = async () => (await visit(p.slug)).text;
    const act = (path: string) => o.c.post(`/api/v2/${path}`).set("Cookie", o.cookie);
    expect(await html()).toContain("Website</bdi> is unavailable");
    await put(o, p.id, [{ monitorId: a, displayName: "Shop" }, { monitorId: b, displayName: "Search" }]);
    expect(await html()).toContain("Search");
    expect((await act(`incidents/${incidentId}/updates`).send({ message: "A disk is <full>.\nWe add another." })).status).toBe(201);
    expect(await html()).toContain("A disk is &lt;full&gt;.\nWe add another.");
    expect((await act(`monitors/${b}/pause`)).status).toBeLessThan(300);
    expect((await load(p.slug)).services.map((x) => x.state)).toEqual(["unavailable", "paused"]);
    expect(await html()).toContain("Paused");
    // Deleting only sets deleted_at.
    expect((await o.c.delete(`/api/v2/monitors/${a}`).set("Cookie", o.cookie)).status).toBe(204);
    const left = await load(p.slug);
    expect(left.services.map((x) => x.name)).toEqual(["Search"]);
    expect(left.incidents).toEqual([]);
    expect(await html()).not.toContain("Shop");
  });

  it("one DOWN round is not \"unavailable\", and old rounds mean no recent data", async () => {
    const o = await signUp(t.app, "public");
    const ids = {
      down: await monitor(o.id), old: await monitor(o.id), slow: await monitor(o.id, 600), slowOld: await monitor(o.id, 600),
      silent: await monitor(o.id), never: await monitor(o.id),
      job: await cron(o.id, { period: 86_400 }), jobOld: await cron(o.id, { period: 86_400 }),
      expr: await cron(o.id, { cron: "0 3 * * *", nextDue: "1 hour" }), exprOld: await cron(o.id, { cron: "0 3 * * *", nextDue: "-2 hours" }),
      exprNew: await cron(o.id, { cron: "0 3 * * *" }),
    };
    await round(ids.down, "now() - INTERVAL '70 seconds'", "UP");
    await round(ids.down, "now() - INTERVAL '10 seconds'", "DOWN");
    await round(ids.old, "now() - INTERVAL '6 minutes'", "UP");
    await round(ids.slow, "now() - INTERVAL '29 minutes'", "UP");
    await round(ids.slowOld, "now() - INTERVAL '31 minutes'", "UP");
    // The checker runs, but no city answers: the last answer is what counts.
    await round(ids.silent, "now() - INTERVAL '10 minutes'", "UP");
    await round(ids.silent, "now() - INTERVAL '10 seconds'", "UNKNOWN");
    await round(ids.job, "now() - INTERVAL '23 hours'", "UP", "{hb}");
    await round(ids.jobOld, "now() - INTERVAL '26 hours'", "UP", "{hb}");
    for (const id of [ids.expr, ids.exprOld, ids.exprNew]) {
      await round(id, "now() - INTERVAL '23 hours'", "UP", "{hb}");
      await db().query("INSERT INTO monitor_state (monitor_id, verdict, last_round_at) VALUES ($1, 'UP', now() - INTERVAL '23 hours')", [id]);
    }
    await db().query("INSERT INTO monitor_state (monitor_id, verdict, last_round_at) VALUES ($1, 'UP', now())", [ids.silent]);
    const p = await makePage(Object.entries(ids).map(([displayName, monitorId]) => ({ monitorId, displayName })), o);
    const page = await load(p.slug);
    expect(Object.fromEntries(page.services.map((x) => [x.name, x.state]))).toEqual({
      down: "working", old: "no_data", slow: "working", slowOld: "no_data", silent: "no_data", never: "no_data",
      job: "working", jobOld: "no_data", expr: "working", exprOld: "no_data", exprNew: "no_data",
    });
    expect(page.services.map((x) => x.name)).toEqual(Object.keys(ids));
    expect(page.services.find((x) => x.name === "never")!.since).toBeNull();
    const since = page.services.find((x) => x.name === "old")!.since!;
    expect(Math.abs(Date.parse(page.generatedAt) - Date.parse(since) - 360_000)).toBeLessThan(10_000);
  });

  it("90 days, gaps are hollow, today counts", async () => {
    const o = await signUp(t.app, "public");
    const id = await monitor(o.id);
    for (const [at, verdict] of [
      [`${today}`, "UP"], [`${today} + INTERVAL '1 millisecond'`, "DOWN"],
      [`${today} - INTERVAL '1 millisecond'`, "UP"], [`${today} - INTERVAL '2 hours'`, "DEGRADED"], [`${today} - INTERVAL '3 hours'`, "UNKNOWN"],
      [`${today} - INTERVAL '2 days'`, "UP"], [`${today} - INTERVAL '2 days' + INTERVAL '1 minute'`, "UP"],
      [`${today} - INTERVAL '2 days' + INTERVAL '2 minutes'`, "UP"], [`${today} - INTERVAL '2 days' + INTERVAL '3 minutes'`, "DOWN"],
      // Only UNKNOWN rounds: no data.
      [`${today} - INTERVAL '3 days'`, "UNKNOWN"],
      [`${today} - INTERVAL '89 days'`, "UP"], [`${today} - INTERVAL '89 days' - INTERVAL '1 minute'`, "DOWN"],
    ] as const) await round(id, at, verdict);
    await db().query("CALL refresh_continuous_aggregate('uptime_1h', now() - INTERVAL '92 days', now())");
    const p = await makePage([{ monitorId: id, displayName: "Website" }], o);
    const page = await load(p.slug);
    const { days, availability } = page.services[0]!;
    expect(days).toHaveLength(90);
    expect(days[89]!.date).toBe(page.generatedAt.slice(0, 10));
    expect(days.flatMap((d, i) => (d.availability === null ? [] : [[89 - i, d.availability]]))).toEqual([[89, 100], [2, 75], [1, 100], [0, 50]]);
    expect(availability).toBe(77.77); // 7 of 9
    const { text } = await visit(p.slug);
    expect(text.match(/<i class="c \w+" title=/g)).toHaveLength(90);
  });

  it("lists the incidents of 30 days, newest first, at most 50", async () => {
    const o = await signUp(t.app, "public");
    const id = await monitor(o.id);
    const incident = (startedDaysAgo: number, endedDaysAgo: number | null) => db().query(
      `INSERT INTO incidents (monitor_id, user_id, status, first_failure_at, opened_at, resolved_at)
       VALUES ($1, $2, $3::incident_status, now() - make_interval(secs => $4 * 86400), now() - make_interval(secs => $4 * 86400),
               now() - make_interval(secs => $5 * 86400))`,
      [id, o.id, endedDaysAgo === null ? "OPEN" : "RESOLVED", startedDaysAgo, endedDaysAgo]);
    await incident(40, 31);
    await incident(35, 29);
    await incident(10, 9);
    await incident(2, null);
    const p = await makePage([{ monitorId: id, displayName: "Website" }], o);
    const age = async () => {
      const page = await load(p.slug);
      return page.incidents.map((i) => Math.round((Date.parse(page.generatedAt) - Date.parse(i.startedAt)) / 86_400_000));
    };
    expect(await age()).toEqual([2, 10, 35]);
    expect((await load(p.slug)).incidents.map((i) => i.endedAt === null)).toEqual([true, false, false]);
    await db().query(
      `INSERT INTO incidents (monitor_id, user_id, status, first_failure_at, opened_at, resolved_at)
       SELECT $1, $2, 'RESOLVED', now() - n * INTERVAL '1 minute', now() - n * INTERVAL '1 minute', now() FROM generate_series(1, 60) n`, [id, o.id]);
    expect(await age()).toHaveLength(50);
  });

  it("a database error is 503 and not stored", async () => {
    const down = await makeApp({ KA_STATUS_URL: STATUS_URL, DATABASE_URL: `postgres://ka_api@127.0.0.1:${CLOSED_PORT}/keepalive` });
    try {
      const res = await visit("some-page", down.app);
      expect([res.status, res.headers["cache-control"]]).toEqual([503, "no-store"]);
    } finally {
      await down.close();
    }
  });

  it("one render for 50 parallel requests", async () => {
    const p = await makePage([], s);
    let queries = 0;
    const prisma = {
      $queryRaw: (...args: Parameters<Deps["prisma"]["$queryRaw"]>) => {
        queries++;
        return t.deps.prisma.$queryRaw(...args);
      },
    } as unknown as Deps["prisma"];
    const server = createApp({ ...t.deps, prisma }).listen(0);
    try {
      const all = await Promise.all(Array.from({ length: 50 }, () => request(server).get(`/s/${p.slug}`)));
      expect(all.every((r) => r.status === 200)).toBe(true);
      expect(queries).toBe(1);
    } finally {
      server.close();
    }
  });

  it("the API's own host doesn't serve pages, and a query string redirects", async () => {
    const p = await makePage([], s);
    const prod = createApp({ ...t.deps, config: { ...t.deps.config, nodeEnv: "production" } });
    expect((await visit(p.slug, prod).set("Host", "status.example.org")).status).toBe(200);
    for (const path of [p.slug, `_assets/${ASSETS.css}`, `${p.slug}?x=1`]) {
      expect((await visit(path, prod).set("Host", "api-v2.example.org").set("X-Forwarded-Host", "status.example.org")).status).toBe(404);
    }
    const res = await visit(`${p.slug}?utm=1`).set("Host", "evil.test");
    expect([res.status, res.headers.location]).toEqual([301, `${STATUS_URL}/${p.slug}`]);
  });
});
