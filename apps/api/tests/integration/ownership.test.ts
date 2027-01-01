// Nobody can read or change what belongs to someone else, on any route that takes an id.
// A new route with a parameter needs an entry in ROUTES below, or the first test fails.
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { Router } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../src/app.js";
import { mergeKey } from "../../src/lib/rediskeys.js";
import { AAD_CHANNEL_CONFIG, encrypt } from "../../src/lib/secrets.js";
import {
  client, closeOwnerDb, makeApp, ownerDb, randomIp, type Session, signInGuest, signUp, silentLog, type TestApp, testConfig,
} from "./helpers.js";
import { discover, type FoundRoute, hasParam } from "./routes.js";
import { describeDb } from "./setup.js";

/** Switches on the routes for connected apps. */
const MCP = { KA_MCP: "on", KA_API_URL: "http://api.test", KA_MCP_WRITE: "on", KA_MCP_REGISTRATION: "on" };
const DISCORD = "https://discord.com/api/webhooks/123456789012/";

/** The ids of one full set of rows, all of one user. */
type Rows = {
  marker: string; newSlug: string; service: string;
  /** The time of the monitor's round, as in an answer. */
  round: string;
  monitor: string; heartbeat: string; incident: string; channel: string; alert: string; page: string; token: string; app: string; change: string;
};

type Case = {
  id: (r: Rows) => string;
  query?: string;
  /** Made from the victim's rows and once more from the caller's own. */
  body?: (r: Rows) => object;
  /** The answer when a guest may not use the route at all. Otherwise 404. */
  guest?: 403;
  /** The list in the owner's answer that must not be empty. */
  list?: string;
};

const monitor = (r: Rows) => r.monitor;
const heartbeat = (r: Rows) => r.heartbeat;
const incident = (r: Rows) => r.incident;
const channel = (r: Rows) => r.channel;
const alert = (r: Rows) => r.alert;
const page = (r: Rows) => r.page;

const PROVIDER = "names a sign-in provider";
const SECRET = "the signed token in the link is the permission";

/** Every route with a parameter: how to call it, or why it has no owner (a text). */
const ROUTES: Record<string, Case[] | string> = {
  "GET /api/v2/monitors/:id": [{ id: monitor }, { id: heartbeat }],
  "PATCH /api/v2/monitors/:id": [
    { id: monitor, body: (r) => ({ name: "Renamed", intervalS: 120, services: [r.service, "other"] }) },
    { id: heartbeat, body: () => ({ name: "Renamed", services: [] }) },
  ],
  "DELETE /api/v2/monitors/:id": [{ id: monitor }, { id: heartbeat }],
  "POST /api/v2/monitors/:id/pause": [{ id: monitor }],
  "POST /api/v2/monitors/:id/resume": [{ id: heartbeat }], // the seeded one is paused
  "POST /api/v2/monitors/:id/ping-url": [{ id: heartbeat }],
  "GET /api/v2/monitors/:id/rounds": [{ id: monitor, list: "rounds" }],
  "GET /api/v2/monitors/:id/rounds/:scheduledAt": [{ id: monitor }],
  "GET /api/v2/monitors/:id/latency": [{ id: monitor }],
  "GET /api/v2/monitors/:id/regressions": [{ id: monitor, list: "regressions" }],
  "GET /api/v2/monitors/:id/checks": [{ id: monitor, list: "checks" }],
  "GET /api/v2/monitors/:id/policies": [{ id: monitor, list: "policies" }],
  "PUT /api/v2/monitors/:id/policies": [
    { id: monitor, body: (r) => ({ policies: [{ channelId: r.channel, events: ["DOWN"] }] }), guest: 403 },
    { id: monitor, body: () => ({ policies: [] }), guest: 403 },
  ],

  "PATCH /api/v2/channels/:id": [
    { id: channel, body: () => ({ name: "Renamed", enabled: false, config: { url: `${DISCORD}changed` } }) },
  ],
  "DELETE /api/v2/channels/:id": [{ id: channel }],
  "POST /api/v2/channels/:id/test": [{ id: channel }],
  "GET /api/v2/channels/:id/deliveries": [{ id: channel, list: "deliveries" }],

  "GET /api/v2/alerts/:id": [{ id: alert }],
  "POST /api/v2/alerts/:id/retry": [{ id: alert }],

  "GET /api/v2/incidents/:id": [{ id: incident }],
  "POST /api/v2/incidents/:id/ack": [{ id: incident }],
  "POST /api/v2/incidents/:id/updates": [{ id: incident, body: () => ({ message: "We are looking into it" }), guest: 403 }],

  "GET /api/v2/status-pages/:id": [{ id: page }],
  "PATCH /api/v2/status-pages/:id": [{ id: page, body: (r) => ({ title: "Renamed", slug: r.newSlug, published: true }) }],
  "PUT /api/v2/status-pages/:id/monitors": [
    { id: page, body: (r) => ({ monitors: [{ monitorId: r.monitor, displayName: "Renamed" }] }) },
    { id: page, body: () => ({ monitors: [] }) },
  ],
  "DELETE /api/v2/status-pages/:id": [{ id: page }],

  "DELETE /api/v2/tokens/:id": [{ id: (r) => r.token }],
  "DELETE /api/v2/connections/:id": [{ id: (r) => r.app }],
  "POST /api/v2/app-changes/:id/undo": [{ id: (r) => r.change }],
  "POST /api/v2/connect/:id": "a request waits in Redis under its user's id (tested in connect.test.ts)",

  "GET /api/v2/ack/:token": SECRET,
  "POST /api/v2/ack/:token": SECRET,
  "POST /api/v2/auth/oauth/:provider/start": PROVIDER,
  "GET /api/v2/auth/oauth/:provider/callback": PROVIDER,
  "DELETE /api/v2/auth/identities/:provider": `${PROVIDER}; the login is always the caller's own (tested below)`,
};

/** Paths with a handler that is not a route. The first two read the path themselves, the others pass requests on. */
const UNREAD = [
  "/hb", // the secret ping token is the permission
  "/s", // public status pages, by slug
  "/api", // CORS, the Origin check and the general limit
  "/api/v2/incidents", // drops public pages from memory after a change
  "/api/v2/monitors", // the same
  "/api/v2/app-changes", // the same, for Undo
  "/oauth/register", // its own limit and body size
];

const key = (r: FoundRoute) => `${r.method} ${r.path}`;

describe("discovery of the routes with a parameter", () => {
  // Nothing connects: the routes are only listed.
  const config = testConfig({ DATABASE_URL: "postgres://localhost:1/none", REDIS_URL: "redis://localhost:1/0", ...MCP });
  const redis = { call: async () => "sha", on: () => undefined };
  const app = createApp({ config, prisma: {}, redis, subscriber: redis, log: silentLog } as unknown as Deps);
  const { routes, unread } = discover(app.router);
  const found = routes.filter(hasParam).map(key);

  it("every one has an entry in ROUTES", () => {
    const missing = found.filter((k) => !(k in ROUTES));
    expect(missing, `Add an entry to ROUTES in ownership.test.ts for: ${missing.join(", ")}`).toEqual([]);
  });

  it("every entry still has its route", () => {
    const gone = Object.keys(ROUTES).filter((k) => !found.includes(k));
    expect(gone, `Remove these from ROUTES in ownership.test.ts: ${gone.join(", ")}`).toEqual([]);
  });

  it("finds the known routes", () => {
    expect(found).toEqual(expect.arrayContaining([
      "PUT /api/v2/monitors/:id/policies", "DELETE /api/v2/tokens/:id", "POST /api/v2/auth/oauth/:provider/start",
    ]));
    expect(found.length).toBeGreaterThanOrEqual(31);
    expect(routes.map(key)).toEqual(expect.arrayContaining(["GET /healthz", "POST /api/v2/deploys", "GET /api/v2/monitors"]));
  });

  it("knows every path whose handler is not a route", () => {
    expect(unread, "A handler that is not a route may take an id from the path. Check it, then list it in UNREAD in ownership.test.ts")
      .toEqual([...UNREAD].sort());
  });

  it("finds routes however they are registered", () => {
    const h: express.RequestHandler = (_req, res) => void res.end();
    const test = express();
    const outer = Router();
    const inner = Router();
    inner.get("/:id", h, h);
    inner.route("/:id/parts/:part").put(h).delete(h);
    inner.all("/any/:id", h);
    inner.get(["/a/:id", "/b/:id"], h);
    inner.get(/^\/re\/(\d+)$/, h);
    outer.use("/things", h, inner);
    outer.use("/:owner/files", Router().post("/", h));
    test.use("/api", outer);
    test.get("/top/:id", h);
    test.use("/raw", h);
    test.use("/app", express().get("/:id", h));
    test.use("/empty", Router().use(h));
    const seen = discover(test.router);
    expect(seen.routes.filter(hasParam).map(key).sort()).toEqual([
      "* /api/things/any/:id",
      "DELETE /api/things/:id/parts/:part",
      "GET /api/things/:id",
      "GET /api/things/a/:id",
      "GET /api/things/b/:id",
      "GET /api/things/^\\/re\\/(\\d+)$/",
      "GET /top/:id",
      "POST /api/:owner/files",
      "PUT /api/things/:id/parts/:part",
    ].sort());
    expect(seen.unread).toEqual(["/api/things", "/app", "/empty", "/raw"]);
  });
});

const MONITORS_OF = "SELECT id FROM monitors WHERE user_id = ANY($1::uuid[])";
const INCIDENTS_OF = "SELECT id FROM incidents WHERE user_id = ANY($1::uuid[])";
const own = "user_id = ANY($1::uuid[])";
const ofMonitor = `monitor_id IN (${MONITORS_OF})`;
/** Every table with rows of a user, and which rows those are. */
const TABLES: Record<string, string> = {
  users: "id = ANY($1::uuid[])",
  user_identities: own, refresh_tokens: own, api_tokens: own,
  oauth_grants: own, oauth_codes: own, oauth_tokens: `grant_id IN (SELECT id FROM oauth_grants WHERE ${own})`,
  monitor_changes: own, app_writes: own,
  monitors: own, heartbeats: ofMonitor, monitor_state: ofMonitor, rounds: ofMonitor, check_results: ofMonitor,
  accuracy_measurements: ofMonitor, regressions: own,
  deploys: own, monitor_deploy_links: ofMonitor,
  status_pages: own, status_page_monitors: own,
  incident_groups: own, incidents: own, incident_events: `incident_id IN (${INCIDENTS_OF})`,
  notification_channels: own, notification_policies: own, outbox: own, alert_deliveries: own,
  chaos_sessions: own, chaos_truth: `session_id IN (SELECT id FROM chaos_sessions WHERE ${own})`,
};

/** All rows of these users, in full. */
async function snapshot(...userIds: string[]): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [table, where] of Object.entries(TABLES)) {
    const { rows } = await ownerDb().query(
      `SELECT to_jsonb(t) AS row FROM ${table} t WHERE ${where} ORDER BY to_jsonb(t)::text`, [userIds]);
    out[table] = rows.map((r) => r.row);
  }
  return out;
}

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

describeDb("rows of another user", () => {
  let t: TestApp;
  let server: http.Server;
  let victim: Session;
  let member: Session;
  let guest: Session;
  let theirs: Map<Session, Rows>;

  const insert = async (sql: string, values: unknown[]): Promise<string> =>
    (await ownerDb().query(`${sql} RETURNING id`, values)).rows[0].id;

  /** One row of everything a user can have. */
  async function seed(userId: string): Promise<Rows> {
    const db = ownerDb();
    const marker = `own-${randomBytes(6).toString("hex")}`;
    const service = `${marker}-svc`;
    const deploy = await insert(
      "INSERT INTO deploys (user_id, service, version, url) VALUES ($1, $2, $3, $4)",
      [userId, service, `${marker}-v1`, `https://ci.example.com/${marker}`]);
    const monitor = await insert(
      "INSERT INTO monitors (user_id, type, name, target, tags) VALUES ($1, 'HTTP', $2, $3, ARRAY[$4::text])",
      [userId, `${marker}-monitor`, `https://example.com/${marker}`, `${marker}-tag`]);
    const heartbeat = await insert(
      `INSERT INTO monitors (user_id, type, name, target, regions, failure_threshold, recovery_threshold, paused_at)
       VALUES ($1, 'HEARTBEAT', $2, NULL, '{}', 1, 1, now())`,
      [userId, `${marker}-cron`]);
    await db.query(
      `INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s, last_ping_at, last_ping_ok)
       VALUES ($1, $2, 'abcdef', 300, now(), true)`,
      [heartbeat, randomBytes(32)]);
    await db.query("INSERT INTO monitor_deploy_links (monitor_id, service) VALUES ($1, $2), ($3, $2)", [monitor, service, heartbeat]);
    await db.query(`INSERT INTO monitor_state (monitor_id, verdict, region_status) VALUES ($1, 'DOWN', '{"fra": {"ok": false, "ms": 100}}')`, [monitor]);
    const { rows: [{ scheduled_at: scheduledAt }] } = await db.query(
      `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at, verdict,
                           reporting, failures, closed_at, close_reason)
       VALUES (now() - interval '2 minutes', $1, '{fra}', 1, now(), now(), 'DOWN', 1, 1, now(), 'ALL_REPORTED')
       RETURNING scheduled_at`,
      [monitor]);
    await db.query(
      `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok,
                                  status_code, error_class, error_detail, total_ms)
       VALUES (now() - interval '2 minutes', $1, 'fra', 'PROBE', 'aws:test', now(), now(), false, 503, 'HTTP_5XX', $2, 100)`,
      [monitor, marker]);
    await db.query(
      `INSERT INTO regressions (monitor_id, user_id, region, changepoint_at, before_ms, after_ms, deploy_id)
       VALUES ($1, $2, 'fra', now(), 100, 900, $3)`,
      [monitor, userId, deploy]);
    const group = await insert("INSERT INTO incident_groups (user_id, cause_summary) VALUES ($1, $2)", [userId, marker]);
    const incident = await insert(
      `INSERT INTO incidents (monitor_id, user_id, group_id, first_failure_at, opened_at, error_class, failing_regions,
                              summary, suspected_deploy_id)
       VALUES ($1, $2, $3, now() - interval '2 minutes', now() - interval '1 minute', 'HTTP_5XX', '{fra}', $4, $5)`,
      [monitor, userId, group, `${marker} is down`, deploy]);
    await db.query(
      "INSERT INTO incident_events (incident_id, kind, data) VALUES ($1, 'OPENED', jsonb_build_object('body', $2::text))",
      [incident, marker]);

    const config = encrypt(t.deps.config.encKeys, Buffer.from(JSON.stringify({ url: `${DISCORD}${marker}` })), AAD_CHANNEL_CONFIG);
    const channel = await insert(
      "INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id) VALUES ($1, 'DISCORD', $2, $3, $4)",
      [userId, `${marker}-channel`, config.data, config.keyId]);
    await db.query("INSERT INTO notification_policies (monitor_id, channel_id, user_id) VALUES ($1, $2, $3)", [monitor, channel, userId]);
    const outboxKey = `test:${randomUUID()}`;
    const alert = await insert(
      `INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, status, attempts, last_error)
       VALUES ($1, $2, $3, $4, 'DOWN', jsonb_build_object('summary', $5::text), 'FAILED', 3, $5::text)`,
      [outboxKey, userId, channel, incident, marker]);
    await db.query(
      `INSERT INTO alert_deliveries (outbox_id, idempotency_key, user_id, channel_id, attempt, delivered, http_status, error)
       VALUES ($1, $2, $3, $4, 1, false, 500, $5)`,
      [alert, outboxKey, userId, channel, marker]);

    const page = await insert(
      "INSERT INTO status_pages (user_id, slug, title) VALUES ($1, $2, $3)", [userId, `${marker}-page`, `${marker}-title`]);
    await db.query(
      `INSERT INTO status_page_monitors (status_page_id, monitor_id, user_id, display_name, position) VALUES ($1, $2, $3, $4, 0)`,
      [page, monitor, userId, `${marker}-shown`]);
    const token = await insert(
      "INSERT INTO api_tokens (user_id, name, token_prefix, token_hash) VALUES ($1, $2, 'ka_abcd', $3)",
      [userId, `${marker}-token`, randomBytes(32)]);
    const app = await insert(
      `INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, expires_at)
       VALUES ($1, $2, $3, '{read}', now() + interval '1 day')`,
      [userId, `https://app.example.com/${marker}`, `${marker}-app`]);
    await db.query("INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES ($1, $2, 'refresh', now() + interval '1 day')",
      [randomBytes(32), app]);
    // An app paused this one.
    const change = randomUUID();
    const paused = await insert(
      `INSERT INTO monitors (user_id, type, name, target, paused_at, set_by_app)
       VALUES ($1, 'HTTP', $2, $3, now(), jsonb_build_object('paused_at', $4::text))`,
      [userId, `${marker}-paused`, `https://example.com/${marker}/paused`, change]);
    await db.query(
      `INSERT INTO monitor_changes (id, user_id, monitor_id, grant_id, app_name, app_host, kind, changes, risky)
       VALUES ($1, $2, $3, $4, $5, 'app.example.com', 'PAUSED', '{"paused": {"from": false, "to": true, "by": null}}', true)`,
      [change, userId, paused, app, `${marker}-app`]);
    await db.query("INSERT INTO app_writes (user_id, grant_id) VALUES ($1, $2)", [userId, app]);
    return { marker, newSlug: `${marker}-new`, service, round: scheduledAt.toISOString(), monitor, heartbeat, incident, channel, alert, page, token, app, change };
  }

  const addGoogle = (userId: string) => ownerDb().query(
    "INSERT INTO user_identities (provider, provider_subject, user_id, email) VALUES ('google', $1, $2, $3)",
    [randomUUID(), userId, `${randomUUID()}@example.io`]);

  type Answer = { status: number; body: any; text: string };
  async function call(who: Session | null, method: string, url: string, body?: object): Promise<Answer> {
    const c = who?.c ?? client(t.app);
    const req = c[method.toLowerCase() as "get" | "post" | "patch" | "put" | "delete"](url);
    if (who) req.set("Cookie", who.cookie);
    const res = await (body === undefined ? req : req.send(body));
    return { status: res.status, body: res.body, text: res.text ?? "" };
  }

  /** The victim's ids and texts must not be in an answer. `rows` is what the victim had. */
  function expectNothingOf(rows: Record<string, unknown[]>, answer: Answer, what: string) {
    const all = JSON.stringify(rows);
    const values = new Set([...(all.match(UUID) ?? []), ...(all.match(/own-[0-9a-f]{12}/g) ?? [])]);
    expect(values.size).toBeGreaterThan(5);
    expect([...values].filter((v) => answer.text.includes(v)), what).toEqual([]);
  }

  /** Runs calls that must change nothing, and publish nothing about the victim's rows. */
  async function unchanged(run: (before: Record<string, unknown[]>) => Promise<void>) {
    const everyone = [victim.id, member.id, guest.id];
    const before = await snapshot(...everyone);
    const mine = await snapshot(victim.id);
    const publish = vi.spyOn(t.deps.redis, "publish");
    let sent: string;
    try {
      await run(mine);
      sent = JSON.stringify(publish.mock.calls);
    } finally {
      publish.mockRestore();
    }
    expect(await snapshot(...everyone)).toEqual(before);
    const ids = JSON.stringify(mine.monitors).match(UUID)!.filter((id) => id !== victim.id);
    expect(ids.filter((id) => sent.includes(id))).toEqual([]);
  }

  beforeAll(async () => {
    t = await makeApp({ ...MCP, KA_STATUS_URL: "https://status.example.org" });
    server = t.app.listen(0);
    await new Promise<void>((r) => server.once("listening", () => r()));
    victim = await signUp(t.app, "victim");
    member = await signUp(t.app, "other");
    guest = await signInGuest(t.app);
    theirs = new Map([[member, await seed(member.id)], [guest, await seed(guest.id)]]);
    await addGoogle(victim.id);
    await addGoogle(member.id);
  }, 60_000);
  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await t?.close();
    await closeOwnerDb();
  });

  it("the snapshot covers every table with rows of a user", async () => {
    const { rows } = await ownerDb().query(
      `SELECT DISTINCT c.table_name FROM information_schema.columns c
       JOIN information_schema.tables b USING (table_schema, table_name)
       WHERE c.table_schema = 'public' AND b.table_type = 'BASE TABLE'
         AND c.column_name IN ('user_id', 'monitor_id', 'incident_id', 'channel_id', 'status_page_id', 'session_id')`);
    const names = rows.map((r) => r.table_name as string);
    expect(names).toContain("monitors");
    expect(names.filter((n) => !(n in TABLES)), "Add these tables to TABLES in ownership.test.ts").toEqual([]);
  });

  const cases = Object.entries(ROUTES).flatMap(([route, entry]) =>
    typeof entry === "string" ? [] : entry.map((c, i) => ({ route, c, name: entry.length > 1 ? `${route} (${i + 1})` : route })));

  it.each(cases)("$name", async ({ route, c }) => {
    const [method, path] = route.split(" ") as [string, string];
    const rows = await seed(victim.id);
    const url = (id: string) => path.replace(/:\w+/, id).replace(":scheduledAt", rows.round) + (c.query ?? "");
    const target = url(c.id(rows));

    await unchanged(async (mine) => {
      const nobody = await call(null, method, target, c.body?.(rows));
      expect(nobody.status, "not signed in").toBe(401);
      expectNothingOf(mine, nobody, "not signed in");

      for (const [who, role] of [[member, "another member"], [guest, "a guest"]] as const) {
        const [status, code] = who === guest && c.guest ? [c.guest, "GUEST_NOT_ALLOWED"] : [404, "NOT_FOUND"];
        const bodies = c.body ? [c.body(rows), c.body(theirs.get(who)!)] : [undefined];
        for (const body of bodies) {
          const res = await call(who, method, target, body);
          expect(res, role).toMatchObject({ status, body: { error: { code } } });
          // Word for word the answer for an id that doesn't exist.
          expect(res, role).toEqual(await call(who, method, url(randomUUID()), body));
          expectNothingOf(mine, res, role);
        }
      }
    });

    // The same call is right when the owner makes it, and the snapshot sees what it changes.
    const before = await snapshot(victim.id);
    const res = await call(victim, method, target, c.body?.(rows));
    expect(res.status, `the owner: ${res.text}`).toBeGreaterThanOrEqual(200);
    expect(res.status, `the owner: ${res.text}`).toBeLessThan(300);
    if (c.list) expect(res.body[c.list].length).toBeGreaterThan(0);
    if (method === "GET") expect(await snapshot(victim.id)).toEqual(before);
    else expect(await snapshot(victim.id)).not.toEqual(before);
  });

  it("a monitor id in the list of an own status page", async () => {
    const rows = await seed(victim.id);
    const mine = theirs.get(member)!;
    const put = (id: string) => call(member, "PUT", `/api/v2/status-pages/${mine.page}/monitors`,
      { monitors: [{ monitorId: mine.monitor, displayName: "Mine" }, { monitorId: id, displayName: "Other" }] });
    await unchanged(async (before) => {
      const res = await put(rows.monitor);
      expect(res).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
      expect(res).toEqual(await put(randomUUID()));
      expectNothingOf(before, res, "status page");
    });
    expect((await put(mine.heartbeat)).status).toBe(200);
  });

  it("a channel id in the policies of an own monitor", async () => {
    const rows = await seed(victim.id);
    const mine = theirs.get(member)!;
    const put = (id: string) => call(member, "PUT", `/api/v2/monitors/${mine.heartbeat}/policies`,
      { policies: [{ channelId: id, events: ["DOWN"] }] });
    await unchanged(async (before) => {
      const res = await put(rows.channel);
      expect(res).toMatchObject({ status: 400, body: { error: { message: "Unknown channel" } } });
      expect(res).toEqual(await put(randomUUID()));
      expectNothingOf(before, res, "policies");
    });
    expect((await put(mine.channel)).status).toBe(200);
  });

  it("monitor ids kept in a merge", async () => {
    const rows = await seed(victim.id);
    const other = theirs.get(guest)!; // a guest that waits for nobody
    const m = await signUp(t.app, "merge");
    const waiting = await signInGuest(t.app);
    const brought = await seed(waiting.id);
    await t.deps.redis.set(mergeKey(m.id), waiting.id, "EX", 600);
    const merge = (who: Session | null, keep: string[]) => call(who, "POST", "/api/v2/auth/merge", { keep });

    const before = await snapshot(m.id, waiting.id);
    await unchanged(async (mine) => {
      expect((await merge(null, [brought.monitor])).status).toBe(401);
      expect((await merge(guest, [brought.monitor])).status).toBe(403);
      // Someone without a waiting guest can't name one of another member's.
      expect(await merge(member, [brought.monitor])).toMatchObject({ status: 409, body: { error: { code: "NO_PENDING_MERGE" } } });
      const unknown = await merge(m, [brought.monitor, randomUUID()]);
      for (const id of [rows.monitor, other.monitor]) {
        const res = await merge(m, [brought.monitor, id]);
        expect(res).toMatchObject({ status: 400, body: { error: { message: "Unknown monitor" } } });
        expect(res).toEqual(unknown);
        expectNothingOf(mine, res, "merge");
      }
    });
    expect(await snapshot(m.id, waiting.id)).toEqual(before);

    expect((await merge(m, [brought.monitor])).status).toBe(200);
    const { rows: kept } = await ownerDb().query("SELECT id FROM monitors WHERE user_id = $1 AND deleted_at IS NULL", [m.id]);
    expect(kept).toEqual([{ id: brought.monitor }]);
  });

  it("a monitor id in the filter of incidents and deploys", async () => {
    const rows = await seed(victim.id);
    await unchanged(async (before) => {
      for (const list of ["incidents", "deploys"]) {
        const get = (who: Session | null, id: string) => call(who, "GET", `/api/v2/${list}?monitorId=${id}`);
        expect((await get(null, rows.monitor)).status).toBe(401);
        for (const who of [member, guest]) {
          const res = await get(who, rows.monitor);
          if (list === "incidents") expect(res).toMatchObject({ status: 200, body: { incidents: [] } });
          else expect(res).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
          expect(res).toEqual(await get(who, randomUUID()));
          expectNothingOf(before, res, list);
        }
        const res = await get(victim, rows.monitor);
        expect(res.status).toBe(200);
        expect(res.body[list]).toHaveLength(1);
      }
    });
  });

  it("a service name that another user has too", async () => {
    const rows = await seed(victim.id);
    const mine = theirs.get(member)!;
    const before = await snapshot(victim.id);
    // Linking a service of that name shows none of the victim's deploys.
    expect((await call(member, "PATCH", `/api/v2/monitors/${mine.heartbeat}`, { services: [rows.service] })).status).toBe(200);
    const none = await call(member, "GET", `/api/v2/deploys?monitorId=${mine.heartbeat}`);
    expect(none).toMatchObject({ status: 200, body: { deploys: [] } });
    // A deploy of it counts for the sender's monitors only.
    const made = await call(member, "POST", "/api/v2/tokens", { name: "CI" });
    expect(made.status).toBe(201);
    const res = await client(t.app).post("/api/v2/deploys").set("Authorization", `Bearer ${made.body.secret}`)
      .send({ service: rows.service, version: "v9" });
    expect(res.status).toBe(201);
    expect(res.body.linkedMonitors).toBe(1);
    expect(await snapshot(victim.id)).toEqual(before);
  });

  it("removing a provider login only removes the caller's", async () => {
    const before = await snapshot(victim.id);
    const unlink = (who: Session | null) => call(who, "DELETE", "/api/v2/auth/identities/google");
    expect((await unlink(null)).status).toBe(401);
    expect((await unlink(guest)).status).toBe(403);
    expect((await unlink(member)).status).toBe(204);
    expect(await unlink(member)).toMatchObject({ status: 404, body: { error: { code: "NOT_LINKED" } } });
    expect(await snapshot(victim.id)).toEqual(before);
  });

  it("monitor ids of the live stream", async () => {
    const rows = await seed(victim.id);
    const { port } = server.address() as AddressInfo;
    /** Reads until the answer ends or the stream is ready, then leaves. */
    const live = (who: Session | null, ids: string[]) => new Promise<Answer>((resolve, reject) => {
      const headers = { "X-Forwarded-For": randomIp(), ...(who && { Cookie: who.cookie }) };
      const req = http.get({ host: "127.0.0.1", port, path: `/api/v2/live?monitors=${ids.join(",")}`, headers }, (res) => {
        let text = "";
        const done = () => {
          resolve({ status: res.statusCode!, body: res.statusCode === 200 ? {} : JSON.parse(text), text });
          req.destroy();
        };
        res.setEncoding("utf8");
        res.on("error", () => undefined); // our own destroy
        res.on("data", (d: string) => {
          text += d;
          if (text.includes("event: ready")) done();
        });
        res.on("end", done);
      });
      req.on("error", reject);
    });

    await unchanged(async (before) => {
      expect((await live(null, [rows.monitor])).status).toBe(401);
      for (const who of [member, guest]) {
        const mine = theirs.get(who)!.monitor;
        for (const others of [[], [mine]]) {
          const res = await live(who, [...others, rows.monitor]);
          expect(res).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
          expect(res).toEqual(await live(who, [...others, randomUUID()]));
          expectNothingOf(before, res, "live");
        }
        expect(await live(who, [mine])).toMatchObject({ status: 200, text: expect.stringContaining("event: ready") });
      }
      expect((await live(victim, [rows.monitor])).status).toBe(200);
    });
  });
});
