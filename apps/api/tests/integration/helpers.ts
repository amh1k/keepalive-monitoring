import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import request from "supertest";
import type { Deps } from "../../src/app.js";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createPrisma } from "../../src/lib/db.js";
import type { Logger } from "../../src/lib/log.js";
import { createRedis, createSubscriber } from "../../src/lib/redis.js";
import { env } from "./setup.js";

export const ORIGIN = "http://localhost:5173";
export const TEST_LINK_SECRET = "test-link-secret-test-link-secret-0123";
/** A TCP port nothing listens on. */
export const CLOSED_PORT = 1;

export const silentLog: Logger = { info() {}, warn() {}, error() {} };

export function testConfig(overrides: Record<string, string> = {}) {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: env.apiUrl,
    REDIS_URL: env.redisUrl,
    KA_JWT_SECRET: "test-secret-test-secret-test-secret!",
    KA_ENC_KEYS: `1:${Buffer.alloc(32, 7).toString("base64")}`,
    KA_WEB_ORIGIN: ORIGIN,
    KA_TRUST_PROXY: "1",
    KA_COOKIE_SECURE: "false",
    KA_LINK_SECRET: TEST_LINK_SECRET,
    KA_WEB_URL: ORIGIN,
    ...overrides,
  });
}

export type TestApp = { app: ReturnType<typeof createApp>; deps: Deps; close(): Promise<void> };

/** Builds the app as index.ts does. Overrides point DATABASE_URL or REDIS_URL elsewhere. */
export async function makeApp(overrides: Record<string, string> = {}): Promise<TestApp> {
  const config = testConfig(overrides);
  const prisma = createPrisma(config.databaseUrl);
  const redis = createRedis(config.redisUrl);
  const subscriber = createSubscriber(config.redisUrl);
  for (const c of [redis, subscriber]) c.on("error", () => {});
  if (!overrides.REDIS_URL) {
    await new Promise<void>((resolve) => (redis.status === "ready" ? resolve() : redis.once("ready", () => resolve())));
  }
  const deps: Deps = { config, prisma, redis, subscriber, log: silentLog };
  return {
    app: createApp(deps, { heartbeatMs: 100 }),
    deps,
    async close() {
      redis.disconnect();
      subscriber.disconnect();
      await prisma.$disconnect();
    },
  };
}

let owner: pg.Pool | undefined;
/** Owner connection for fixtures and assertions. */
export function ownerDb(): pg.Pool {
  return (owner ??= new pg.Pool({ connectionString: env.ownerUrl, max: 2 }));
}

/** Ids of the users this test file signed up (accounts and guests), deleted by closeOwnerDb. */
const createdUsers = new Set<string>();

/** Tracks a user created without a JSON answer (e.g. a provider sign-in's redirect), so closeOwnerDb deletes it. */
export const trackUser = (id: string) => void createdUsers.add(id);

/** Deletes the tracked users, then closes the owner pool. Call it in afterAll. */
export async function closeOwnerDb() {
  if (createdUsers.size) {
    const ids = [...createdUsers];
    createdUsers.clear();
    // rounds and check_results have no foreign key to monitors; the rest cascades from users.
    const mine = "SELECT id FROM monitors WHERE user_id = ANY($1::uuid[])";
    await ownerDb().query(`DELETE FROM check_results WHERE monitor_id IN (${mine})`, [ids]);
    await ownerDb().query(`DELETE FROM rounds WHERE monitor_id IN (${mine})`, [ids]);
    await ownerDb().query("DELETE FROM users WHERE id = ANY($1::uuid[])", [ids]);
  }
  await owner?.end();
  owner = undefined;
}

export const uniqueEmail = (prefix = "user") => `${prefix}-${randomUUID()}@example.io`;

/** A random client IP, so tests never share rate-limit counters. */
export const randomIp = () => `10.${[...randomBytes(3)].join(".")}`;

/** A supertest wrapper that sends one fixed client IP and the allowed Origin. */
export function client(app: TestApp["app"], ip = randomIp()) {
  const wrap = (t: request.Test) =>
    t.set("X-Forwarded-For", ip).set("Origin", ORIGIN).on("response", (res: request.Response) => {
      const id = res.body?.user?.id;
      if (typeof id === "string") createdUsers.add(id);
    });
  const agent = request(app);
  return {
    ip,
    get: (path: string) => wrap(agent.get(path)),
    post: (path: string) => wrap(agent.post(path)),
    patch: (path: string) => wrap(agent.patch(path)),
    put: (path: string) => wrap(agent.put(path)),
    delete: (path: string) => wrap(agent.delete(path)),
  };
}

/** The value of a Set-Cookie cookie, or undefined. */
export function cookieValue(res: request.Response, name: string): string | undefined {
  const raw = res.headers["set-cookie"] as unknown as string[] | undefined;
  const hit = raw?.find((c) => c.startsWith(`${name}=`));
  return hit ? decodeURIComponent(hit.slice(name.length + 1).split(";")[0]!) : undefined;
}

/** A Cookie header from a response's session cookies. */
export function sessionCookies(res: request.Response): string {
  return ["ka_at", "ka_rt"]
    .map((n) => [n, cookieValue(res, n)] as const)
    .filter(([, v]) => v)
    .map(([n, v]) => `${n}=${encodeURIComponent(v!)}`)
    .join("; ");
}

export type Session = { cookie: string; id: string; c: ReturnType<typeof client> };

/** The link of the newest account confirmation mail queued for a user. */
export async function confirmationLink(userId: string): Promise<string> {
  const { rows } = await ownerDb().query(
    `SELECT payload->>'link' AS link FROM outbox
     WHERE user_id = $1 AND channel_id IS NULL AND payload->>'kind' = 'confirm_account'
     ORDER BY created_at DESC LIMIT 1`,
    [userId],
  );
  if (!rows[0]) throw new Error(`no confirmation mail for ${userId}`);
  return rows[0].link as string;
}

export const linkToken = (link: string) => link.slice(link.lastIndexOf("/") + 1);

/** Clicks the newest confirmation link of a user (from a browser with `cookie`, if given). */
export async function confirmEmail(app: TestApp["app"], userId: string, cookie?: string) {
  const req = client(app).post("/api/v2/auth/confirm-email");
  if (cookie) req.set("Cookie", cookie);
  return req.send({ token: linkToken(await confirmationLink(userId)) });
}

/** Registers, confirms the email and returns the member's cookies and client. */
export async function signUp(app: TestApp["app"], prefix = "user", email = uniqueEmail(prefix)): Promise<Session> {
  const c = client(app);
  const res = await c.post("/api/v2/auth/register").send({ email, password: "correct horse battery" });
  if (res.status !== 201) throw new Error(`register: ${res.status} ${JSON.stringify(res.body)}`);
  const ok = await confirmEmail(app, res.body.user.id);
  if (ok.status !== 200) throw new Error(`confirm: ${ok.status} ${JSON.stringify(ok.body)}`);
  return { cookie: sessionCookies(ok), id: ok.body.user.id, c };
}

/** Starts a new guest session. */
export async function signInGuest(app: TestApp["app"], ip?: string): Promise<Session> {
  const c = client(app, ip);
  const res = await c.post("/api/v2/auth/guest");
  if (res.status !== 201) throw new Error(`guest: ${res.status} ${JSON.stringify(res.body)}`);
  return { cookie: sessionCookies(res), id: res.body.user.id, c };
}

/** Owner fixtures: a monitor and an incident on it (opened `openedAgoS` seconds ago, first failure 20 s earlier). */
export async function seedIncident(
  userId: string,
  opts: { monitorId?: string; status?: "OPEN" | "ACKNOWLEDGED" | "RESOLVED"; openedAgoS?: number; name?: string } = {},
): Promise<{ monitorId: string; incidentId: string }> {
  const monitorId = opts.monitorId ?? (await ownerDb().query(
    `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', $2, 'https://example.com') RETURNING id`,
    [userId, opts.name ?? "Shop API"],
  )).rows[0].id;
  const status = opts.status ?? "OPEN";
  const ago = opts.openedAgoS ?? 60;
  const { rows } = await ownerDb().query(
    `INSERT INTO incidents (monitor_id, user_id, status, first_failure_at, opened_at, acknowledged_at, resolved_at,
                            error_class, failing_regions, summary)
     VALUES ($1, $2, $3::incident_status, now() - make_interval(secs => $4 + 20), now() - make_interval(secs => $4),
             CASE WHEN $3::incident_status = 'ACKNOWLEDGED' THEN now() END,
             CASE WHEN $3::incident_status = 'RESOLVED' THEN now() END,
             'HTTP_5XX', '{fra,iad,sin}', 'All regions get 5xx')
     RETURNING id`,
    [monitorId, userId, status, ago],
  );
  return { monitorId, incidentId: rows[0].id };
}
