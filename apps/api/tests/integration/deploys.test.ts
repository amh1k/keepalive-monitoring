import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createLogger } from "../../src/lib/log.js";
import { sha256 } from "../../src/lib/tokens.js";
import {
  client, CLOSED_PORT, closeOwnerDb, makeApp, ORIGIN, ownerDb, randomIp, type Session, signInGuest, signUp, type TestApp,
} from "./helpers.js";
import { describeDb } from "./setup.js";

const DEPLOYS = "/api/v2/deploys";
const TOKENS = "/api/v2/tokens";
const API = { service: "api", version: "1.4.2" };

describeDb("deploys and API tokens", () => {
  let t: TestApp;
  let down: TestApp; // without Redis
  beforeAll(async () => {
    t = await makeApp();
    down = await makeApp({ REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0` });
  });
  afterAll(async () => {
    await t?.close();
    await down?.close();
    await closeOwnerDb();
  });

  const member = () => signUp(t.app, "dep");
  const makeToken = (s: Session, name = "CI") => s.c.post(TOKENS).set("Cookie", s.cookie).send({ name });
  const tokens = async (s: Session) => (await s.c.get(TOKENS).set("Cookie", s.cookie)).body.tokens;
  const revoke = (s: Session, id: string) => s.c.delete(`${TOKENS}/${id}`).set("Cookie", s.cookie);
  const token = async (s: Session): Promise<{ id: string; secret: string }> => {
    const res = await makeToken(s);
    if (res.status !== 201) throw new Error(`token: ${res.status} ${JSON.stringify(res.body)}`);
    return { id: res.body.token.id, secret: res.body.secret };
  };
  /** A call as CI makes it: no Origin, no cookies. */
  const deploy = (secret: string, body: object = API, ip = randomIp(), app = t.app) =>
    request(app).post(DEPLOYS).set("X-Forwarded-For", ip).set("Authorization", `Bearer ${secret}`).send(body);
  const list = (s: Session, query = "") => s.c.get(`${DEPLOYS}${query}`).set("Cookie", s.cookie);
  const stored = async (userId: string) =>
    (await ownerDb().query("SELECT * FROM deploys WHERE user_id = $1 ORDER BY deployed_at, id", [userId])).rows;
  const age = (id: string, by: string) =>
    ownerDb().query("UPDATE deploys SET deployed_at = deployed_at - $2::interval WHERE id = $1", [id, by]);
  const monitor = async (userId: string, services: string[]): Promise<string> => {
    const { rows } = await ownerDb().query(
      `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'Site', 'https://example.com') RETURNING id`, [userId]);
    await ownerDb().query(
      "INSERT INTO monitor_deploy_links (monitor_id, service) SELECT $1, unnest($2::text[])", [rows[0].id, services]);
    return rows[0].id;
  };

  it("records a deploy", async () => {
    const s = await member();
    const { id, secret } = await token(s);
    await monitor(s.id, ["api", "web"]);
    await monitor(s.id, ["api"]);
    const gone = await monitor(s.id, ["api"]);
    await ownerDb().query("UPDATE monitors SET deleted_at = now() WHERE id = $1", [gone]);
    await monitor((await member()).id, ["api"]);

    const full = { ...API, commit: "a1b2c3d", url: "https://github.com/me/app/actions/runs/1" };
    const res = await deploy(secret, full);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      deploy: { id: expect.any(String), ...full, source: "WEBHOOK", deployedAt: expect.any(String) }, linkedMonitors: 2,
    });
    expect(await stored(s.id)).toMatchObject([{
      id: res.body.deploy.id, user_id: s.id, service: "api", version: "1.4.2", commit_sha: "a1b2c3d", url: full.url, source: "WEBHOOK",
    }]);
    expect((await tokens(s))[0]).toMatchObject({ id, lastUsedAt: expect.any(String) });
  });

  it("reports zero linked monitors", async () => {
    const s = await member();
    const { secret } = await token(s);
    await monitor(s.id, ["API"]); // another service: names are case-sensitive
    const res = await deploy(secret);
    expect([res.status, res.body.linkedMonitors]).toEqual([201, 0]);
    expect(res.body.deploy).toMatchObject({ commit: null, url: null });
    expect(await stored(s.id)).toHaveLength(1);
  });

  it("a repeat is one deploy, a later rollback is two", async () => {
    const s = await member();
    const { secret } = await token(s);
    const first = await deploy(secret);
    const repeat = await deploy(secret, { ...API, url: "https://example.com/retry" });
    expect([first.status, repeat.status]).toEqual([201, 200]);
    expect(repeat.body).toEqual(first.body); // as it was stored
    // Another version, commit or service is another deploy.
    for (const body of [{ ...API, version: "1.5.0" }, { ...API, commit: "a1b2c3d" }, { ...API, service: "web" }]) {
      expect((await deploy(secret, body)).status, JSON.stringify(body)).toBe(201);
      expect((await deploy(secret, body)).status, JSON.stringify(body)).toBe(200);
    }
    expect(await stored(s.id)).toHaveLength(4);

    // Back to the first version while the others are only seconds old: a rollback, not a repeat.
    const rollback = await deploy(secret);
    expect(rollback.status).toBe(201);
    expect(rollback.body.deploy.id).not.toBe(first.body.deploy.id);
    expect(await stored(s.id)).toHaveLength(5);
  });

  it("ten minutes later the same deploy counts again", async () => {
    const s = await member();
    const { secret } = await token(s);
    const first = await deploy(secret);
    await age(first.body.deploy.id, "9 minutes");
    expect((await deploy(secret)).body.deploy.id).toBe(first.body.deploy.id);
    await age(first.body.deploy.id, "1 minute");
    expect((await deploy(secret)).status).toBe(201);
    expect(await stored(s.id)).toHaveLength(2);

    // The same deploy of another user is theirs.
    const other = await member();
    expect((await deploy((await token(other)).secret)).status).toBe(201);
    expect(await stored(other.id)).toHaveLength(1);
  });

  it("ten parallel repeats are one deploy", async () => {
    const s = await member();
    const { secret } = await token(s);
    const all = await Promise.all(Array.from({ length: 10 }, () => deploy(secret)));
    expect(all.map((r) => r.status).sort()).toEqual([...Array(9).fill(200), 201]);
    expect(new Set(all.map((r) => r.body.deploy.id)).size).toBe(1);
    expect(await stored(s.id)).toHaveLength(1);
  });

  it("a session cookie can't post a deploy", async () => {
    const s = await member();
    const res = await s.c.post(DEPLOYS).set("Cookie", s.cookie).send(API);
    expect([res.status, res.body.error.code]).toEqual([401, "TOKEN_INVALID"]);
    expect(await stored(s.id)).toEqual([]);
  });

  it("a deploy token can't read monitors", async () => {
    const s = await member();
    const { secret } = await token(s);
    for (const path of ["/api/v2/monitors", DEPLOYS, TOKENS, "/api/v2/incidents", "/api/v2/channels", "/api/v2/auth/me"]) {
      const res = await client(t.app).get(path).set("Authorization", `Bearer ${secret}`);
      expect(res.status, path).toBe(401);
      expect((await client(t.app).get(path).set("Cookie", `ka_at=${secret}`)).status, path).toBe(401);
    }
    const make = await client(t.app).post(TOKENS).set("Authorization", `Bearer ${secret}`).send({ name: "second" });
    expect(make.status).toBe(401);
    expect(await tokens(s)).toHaveLength(1);
  });

  it("revoked and malformed tokens are 401", async () => {
    const s = await member();
    const other = await member();
    const { id, secret } = await token(s);
    expect((await deploy(secret)).status).toBe(201);
    for (const res of [await revoke(other, id), await revoke(s, randomUUID()), await revoke(s, "x")]) {
      expect([res.status, res.body.error.code]).toEqual([404, "NOT_FOUND"]);
    }
    expect((await deploy(secret)).status).toBe(200);

    expect((await revoke(s, id)).status).toBe(204);
    expect((await revoke(s, id)).status).toBe(404);
    expect(await tokens(s)).toEqual([]);
    const refused = await deploy(secret);
    expect([refused.status, refused.body.error.code]).toEqual([401, "TOKEN_INVALID"]);
    for (const bad of [`ka_${"a".repeat(43)}`, secret.slice(0, -1), `${secret}a`, secret.toUpperCase(), "x"]) {
      const res = await deploy(bad);
      expect([res.status, res.body]).toEqual([401, refused.body]);
    }
    expect(await stored(s.id)).toHaveLength(1); // what was recorded stays

    // A token without the scope is no token.
    const scoped = await token(s);
    await ownerDb().query("UPDATE api_tokens SET scopes = '{other:write}' WHERE id = $1", [scoped.id]);
    expect((await deploy(scoped.secret)).body).toEqual(refused.body);
    // Its user's end is the token's.
    const third = await token(other);
    await ownerDb().query("DELETE FROM users WHERE id = $1", [other.id]);
    expect((await deploy(third.secret)).body).toEqual(refused.body);
  });

  it("rejects javascript: and ftp: links", async () => {
    const s = await member();
    const { secret } = await token(s);
    for (const url of ["javascript:alert(1)", "ftp://example.com/x", "https://user:pass@example.com/"]) {
      const res = await deploy(secret, { ...API, url });
      expect([res.status, res.body.error.code], url).toEqual([400, "VALIDATION_FAILED"]);
    }
    expect(await stored(s.id)).toEqual([]);
    // The longest link the column takes.
    const url = `https://example.com/${"a".repeat(2048 - 20)}`;
    expect((await deploy(secret, { ...API, url })).body.deploy.url).toBe(url);
  });

  it("the secret is shown once", async () => {
    const lines: string[] = [];
    const app = createApp({ ...t.deps, log: createLogger({}, (l) => void lines.push(l)) });
    const s = await member();
    const c = client(app);
    const res = await c.post(TOKENS).set("Cookie", s.cookie).send({ name: " GitHub " });
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { secret } = res.body;
    expect(secret).toMatch(/^ka_[A-Za-z0-9_-]{43}$/);
    const view = {
      id: expect.any(String), name: "GitHub", tokenPrefix: secret.slice(0, 7), scopes: ["deploys:write"], createdAt: expect.any(String), lastUsedAt: null,
    };
    expect(res.body).toEqual({ token: view, secret });
    const { rows } = await ownerDb().query("SELECT * FROM api_tokens WHERE id = $1", [res.body.token.id]);
    expect(rows[0]).toMatchObject({ user_id: s.id, token_hash: sha256(secret), scopes: ["deploys:write"], revoked_at: null });
    expect(JSON.stringify(rows)).not.toContain(secret);

    const listed = await c.get(TOKENS).set("Cookie", s.cookie);
    expect(listed.body).toEqual({ tokens: [view] });
    expect((await deploy(secret, API, randomIp(), app)).status).toBe(201);
    expect((await deploy(secret, { ...API, version: "" }, randomIp(), app)).status).toBe(400);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(secret);
    expect((await t.deps.redis.keys("ka:rl:deploy*")).join()).not.toContain(secret);

    for (const name of ["", "  ", "a".repeat(101), "a\u0000b"]) expect((await makeToken(s, name)).status).toBe(400);
  });

  it("the last use is written at most once a minute", async () => {
    const s = await member();
    const { id, secret } = await token(s);
    const used = async () => (await ownerDb().query("SELECT last_used_at, xmin::text AS version FROM api_tokens WHERE id = $1", [id])).rows[0];
    await Promise.all(Array.from({ length: 5 }, () => deploy(secret)));
    const first = await used();
    expect(first.last_used_at).not.toBeNull();
    await deploy(secret);
    expect(await used()).toEqual(first);
    await ownerDb().query("UPDATE api_tokens SET last_used_at = now() - interval '61 seconds' WHERE id = $1", [id]);
    await deploy(secret);
    expect((await used()).last_used_at.getTime()).toBeGreaterThanOrEqual(first.last_used_at.getTime());
  });

  it("the webhook works without an Origin header and the token routes don't", async () => {
    const s = await member();
    const { id, secret } = await token(s);
    const res = await deploy(secret);
    expect(res.status).toBe(201);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const bare = [
      request(t.app).post(TOKENS).send({ name: "x" }), request(t.app).delete(`${TOKENS}/${id}`),
      request(t.app).post(TOKENS).set("Origin", "https://evil.test").send({ name: "x" }),
    ];
    for (const r of bare) {
      const refused = await r.set("Cookie", s.cookie).set("X-Forwarded-For", randomIp());
      expect([refused.status, refused.body.error.code]).toEqual([403, "BAD_ORIGIN"]);
    }
    expect(await tokens(s)).toHaveLength(1);
    // GET on the webhook's path is the web app's list.
    const read = await list(s);
    expect([read.status, read.body]).toEqual([200, { deploys: [] }]);
    expect(read.headers["access-control-allow-origin"]).toBe(ORIGIN);
  });

  it("the sixth token and the 61st deploy are refused", async () => {
    const s = await member();
    const made = await Promise.all(Array.from({ length: 8 }, () => makeToken(s)));
    expect(made.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 201, 409, 409, 409]);
    for (const r of made.filter((r) => r.status === 409)) expect(r.body.error.code).toBe("TOKEN_LIMIT");
    expect(await tokens(s)).toHaveLength(5);
    const [first, second] = made.filter((r) => r.status === 201).map((r) => r.body as { token: { id: string }; secret: string });
    // A revoked one makes room.
    expect((await revoke(s, second!.token.id)).status).toBe(204);
    const { secret: spare } = await token(s);

    for (let i = 0; i < 60; i++) expect((await deploy(first!.secret)).status).toBe(i === 0 ? 201 : 200);
    const over = await deploy(first!.secret, { ...API, version: "2" });
    expect([over.status, over.body.error.code]).toEqual([429, "RATE_LIMITED"]);
    expect(await stored(s.id)).toHaveLength(1);
    expect((await deploy(spare)).status).toBe(200); // each token has its own count
  });

  it("unknown tokens count per address, and known ones from there still work", async () => {
    const s = await member();
    const { secret } = await token(s);
    const ip = randomIp();
    const unknown = `ka_${"b".repeat(43)}`;
    for (let i = 0; i < 60; i++) expect((await deploy(i % 2 ? unknown : "x", API, ip)).status).toBe(401);
    expect((await deploy(unknown, API, ip)).status).toBe(429);
    expect((await deploy("x", API, ip)).status).toBe(429);
    expect((await deploy(secret, API, ip)).status).toBe(201);
    expect((await deploy(unknown)).status).toBe(401);
  });

  it("guests can't create tokens; the row decides", async () => {
    const g = await signInGuest(t.app);
    const refused = await makeToken(g);
    expect([refused.status, refused.body.error.code]).toEqual([403, "GUEST_NOT_ALLOWED"]);
    expect(await tokens(g)).toEqual([]);
    // The guest became a member; its access token still says guest.
    await ownerDb().query(
      `UPDATE users SET is_guest = false, guest_expires_at = NULL, email = $2, password_hash = 'x' WHERE id = $1`,
      [g.id, `${randomUUID()}@example.io`]);
    expect((await makeToken(g)).status).toBe(201);
  });

  it("deploys and tokens work while Redis is down", async () => {
    const s = await member();
    const c = client(down.app);
    const made = await c.post(TOKENS).set("Cookie", s.cookie).send({ name: "CI" });
    expect(made.status).toBe(201);
    expect((await deploy(made.body.secret, API, randomIp(), down.app)).status).toBe(201);
    expect((await deploy(`ka_${"c".repeat(43)}`, API, randomIp(), down.app)).status).toBe(401);
  });

  it("lists the deploys of linked services only", async () => {
    const s = await member();
    const { secret } = await token(s);
    const [shop, blog] = [await monitor(s.id, ["api", "web"]), await monitor(s.id, ["blog"])];
    const made: Record<string, { id: string }> = {};
    for (const service of ["api", "web", "blog", "unlinked"]) {
      made[service] = (await deploy(secret, { service, version: "1" })).body.deploy;
    }
    await age(made.api!.id, "3 hours");
    await age(made.web!.id, "30 hours");
    const names = async (query = "") => {
      const res = await list(s, query);
      expect(res.status, query).toBe(200);
      return res.body.deploys.map((d: { service: string }) => d.service);
    };
    expect(await names()).toEqual(["blog", "api"]);
    expect(await names("?hours=1")).toEqual(["blog"]);
    expect(await names("?hours=48")).toEqual(["blog", "api", "web"]);
    expect(await names(`?hours=48&monitorId=${shop}`)).toEqual(["api", "web"]);
    expect((await list(s, `?monitorId=${blog}`)).body.deploys).toEqual([made.blog]);
    for (const q of ["?hours=0", "?hours=49", "?monitorId=x"]) expect((await list(s, q)).status, q).toBe(400);

    // Another user sees neither the deploys nor the monitor, though a service has the same name.
    const other = await member();
    await monitor(other.id, ["api", "blog"]);
    expect((await list(other)).body.deploys).toEqual([]);
    for (const id of [shop, randomUUID()]) expect((await list(other, `?monitorId=${id}`)).status).toBe(404);

    await ownerDb().query("UPDATE monitors SET deleted_at = now() WHERE id = $1", [blog]);
    expect(await names()).toEqual(["api"]);
  });
});
