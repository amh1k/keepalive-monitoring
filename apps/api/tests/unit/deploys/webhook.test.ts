import request from "supertest";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../../src/app.js";
import { loadConfig } from "../../../src/config.js";
import { deployLimitKey } from "../../../src/deploys/tokens.js";
import { sha256 } from "../../../src/lib/tokens.js";

const TOKEN = `ka_${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE"}`;
const PATH = "/api/v2/deploys";
const ORIGIN = "http://localhost:5173";
const BODY = { service: "api", version: "1.4.2" };

/** The app with Redis down. `tokens` answers the token lookup; `earlier` the search for a repeat. */
function setup(tokens: () => Promise<unknown[]> = async () => [{ id: "t1", user_id: "u1" }], earlier: unknown[] = []) {
  const lookup = vi.fn((_sql: TemplateStringsArray, ..._values: unknown[]) => tokens());
  const row = { id: "d1", ...BODY, commit_sha: null, url: null, source: "WEBHOOK", deployed_at: new Date(0) };
  const answers = [earlier, ...(earlier.length ? [] : [[row]]), [{ n: 0 }]];
  const tx = { $executeRaw: vi.fn(async () => 1), $queryRaw: vi.fn(async () => answers.shift()) };
  const $transaction = vi.fn((fn: (t: typeof tx) => unknown) => fn(tx));
  const lines: unknown[] = [];
  const record = (...line: unknown[]) => void lines.push(line);
  const down = () => Promise.reject(new Error("redis is down"));
  const app = createApp({
    config: loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://u:p@localhost/db",
      REDIS_URL: "redis://localhost:6379/0",
      KA_JWT_SECRET: "x".repeat(32),
      KA_ENC_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")}`,
      KA_WEB_ORIGIN: ORIGIN,
      KA_LINK_SECRET: "l".repeat(32),
      KA_WEB_URL: ORIGIN,
    }),
    prisma: { $queryRaw: lookup, $transaction } as unknown as Deps["prisma"],
    redis: { call: down, ping: down, publish: down, get: down } as unknown as Deps["redis"],
    subscriber: { on() {} } as unknown as Deps["subscriber"],
    log: { info: record, warn: record, error: record },
  });
  const post = (authorization?: string, path = PATH) => {
    const r = request(app).post(path);
    return authorization === undefined ? r : r.set("Authorization", authorization);
  };
  return { app, lookup, $transaction, lines, post };
}

describe("the deploy webhook", () => {
  // express-rate-limit reports the missing Redis on the console.
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  afterEach(() => void quiet.mockClear());
  afterAll(() => quiet.mockRestore());

  it("records a deploy without an Origin, also while Redis is down; a repeat is 200", async () => {
    const first = setup();
    const res = await first.post(`Bearer ${TOKEN}`).send(BODY);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      deploy: { id: "d1", ...BODY, commit: null, url: null, source: "WEBHOOK", deployedAt: "1970-01-01T00:00:00.000Z" },
      linkedMonitors: 0,
    });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
    expect(first.lookup).toHaveBeenCalledTimes(1);
    expect(first.lookup.mock.calls[0]).toContainEqual(sha256(TOKEN));
    expect(JSON.stringify(first.lookup.mock.calls)).not.toContain(TOKEN);

    const again = setup(undefined, [{ ...BODY, id: "d0", commit_sha: null, url: null, source: "WEBHOOK", deployed_at: new Date(0) }]);
    const repeat = await again.post(`bearer ${TOKEN}`).send(BODY);
    expect([repeat.status, repeat.body.deploy.id]).toEqual([200, "d0"]);
  });

  it("malformed is 401 without a query, with the answer of an unknown token", async () => {
    const unknown = await setup(async () => []).post(`Bearer ${TOKEN}`).send(BODY);
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual({ error: { code: "TOKEN_INVALID", message: "The API token is missing, wrong or revoked" } });
    const shape = (r: request.Response) =>
      Object.keys(r.headers).filter((h) => !["date", "x-request-id"].includes(h)).sort().map((h) => [h, r.headers[h]]);
    const { post, lookup, $transaction } = setup();
    for (const header of [
      undefined, "", "Bearer", "Bearer ", TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`,
      `Bearer x${TOKEN}`, `Bearer ${TOKEN} x`, `Bearer KA_${TOKEN.slice(3)}`, `Bearer ${TOKEN.slice(0, -1)}+`, "Bearer ka_",
    ]) {
      const res = await post(header).send(BODY);
      expect([res.status, res.body], String(header)).toEqual([401, unknown.body]);
      expect(shape(res), String(header)).toEqual(shape(unknown));
    }
    expect(lookup).not.toHaveBeenCalled();
    expect($transaction).not.toHaveBeenCalled();
  });

  it("the token counts only in the header", async () => {
    const { app, lookup } = setup();
    const res = await request(app).post(`${PATH}?access_token=${TOKEN}`).set("Cookie", `ka_at=${TOKEN}`).send({ ...BODY, token: TOKEN });
    expect(res.status).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("answers a body it can't read in the API's error shape, after the token", async () => {
    const send = (s: ReturnType<typeof setup>, body: string, type = "application/json") =>
      s.post(`Bearer ${TOKEN}`).set("Content-Type", type).send(body);
    const big = JSON.stringify({ ...BODY, url: `https://example.com/${"a".repeat(17_000)}` });
    for (const [body, type, status, code] of [
      ['{"service": ', undefined, 400, "VALIDATION_FAILED"], ["null", undefined, 400, "VALIDATION_FAILED"],
      ["[]", undefined, 400, "VALIDATION_FAILED"], ["", undefined, 400, "VALIDATION_FAILED"],
      [JSON.stringify(BODY), "application/x-www-form-urlencoded", 400, "VALIDATION_FAILED"],
      [big, undefined, 413, "PAYLOAD_TOO_LARGE"],
    ] as const) {
      const s = setup();
      const res = await send(s, body, type);
      expect([res.status, res.body.error.code], body.slice(0, 30)).toEqual([status, code]);
      expect(JSON.stringify([res.body, s.lines])).not.toContain(TOKEN);
      expect(s.$transaction).not.toHaveBeenCalled();
    }
    // Without a token the body isn't looked at.
    expect((await setup().post().set("Content-Type", "application/json").send("{")).status).toBe(401);
  });

  it("other methods reach the web app's routes and their checks", async () => {
    const { app, lookup } = setup();
    const auth = (r: request.Test) => r.set("Authorization", `Bearer ${TOKEN}`);
    const get = await auth(request(app).get(PATH));
    expect([get.status, get.body.error.code]).toEqual([401, "UNAUTHENTICATED"]);
    for (const method of ["put", "patch", "delete"] as const) {
      expect((await auth(request(app)[method](PATH))).body.error.code, method).toBe("BAD_ORIGIN");
    }
    expect((await auth(request(app).post(`${PATH}/x`))).body.error.code).toBe("BAD_ORIGIN");
    const preflight = await request(app).options(PATH).set("Origin", "https://evil.test").set("Access-Control-Request-Method", "POST");
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("a deploy token opens nothing else", async () => {
    const { app, lookup } = setup();
    for (const path of ["/api/v2/monitors", "/api/v2/tokens", "/api/v2/incidents", "/api/v2/channels", "/api/v2/status-pages", "/api/v2/live"]) {
      const res = await request(app).get(path).set("Authorization", `Bearer ${TOKEN}`);
      expect([res.status, res.body.error.code], path).toEqual([401, "UNAUTHENTICATED"]);
    }
    const make = await request(app).post("/api/v2/tokens").set("Origin", ORIGIN).set("Authorization", `Bearer ${TOKEN}`).send({ name: "x" });
    expect(make.status).toBe(401);
    expect(make.headers["cache-control"]).toBe("no-store");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("a database error doesn't repeat the token", async () => {
    const s = setup(() => Promise.reject(new Error("deadlock detected")));
    const res = await s.post(`Bearer ${TOKEN}`).send(BODY);
    expect(res.status).toBe(500);
    expect(res.text).not.toContain("deadlock");
    expect(JSON.stringify(s.lines)).toContain("deadlock");
    expect(JSON.stringify([res.body, s.lines])).not.toContain(TOKEN);
  });
});

it("the limit counts by hash", () => {
  const key = (h: string) => deployLimitKey({ get: () => h } as unknown as Parameters<typeof deployLimitKey>[0]);
  expect(key(`Bearer ${TOKEN}`)).toBe(sha256(TOKEN).toString("hex"));
  expect(key(`bearer  ${TOKEN}`)).toBe(key(`Bearer ${TOKEN}`));
});
