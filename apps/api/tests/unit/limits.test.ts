import jwt from "jsonwebtoken";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../src/app.js";
import { signAccessToken } from "../../src/auth/service.js";
import { loadConfig } from "../../src/config.js";
import { sha256 } from "../../src/lib/tokens.js";
import { newPingToken } from "../../src/monitors/heartbeats.js";

const ORIGIN = "http://localhost:5173";
const SECRET = "x".repeat(32);

/** The app with a Redis that only counts, and a database that knows these ping tokens. */
function setup(pingTokens: string[] = []) {
  const counts = new Map<string, number>();
  const redis = {
    call: async (command: string, ...args: string[]) => {
      if (command === "SCRIPT") return "sha";
      const key = args[2]!;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return [counts.get(key), 60_000];
    },
    publish: async () => 0,
  };
  const known = pingTokens.map((t) => sha256(t).toString("hex"));
  const $queryRaw = vi.fn(async (_sql: TemplateStringsArray, ...values: unknown[]) =>
    values.some((v) => Buffer.isBuffer(v) && known.includes(v.toString("hex"))) ? [{ monitor_id: "m1" }] : []);
  const nothing = () => {};
  const deps = {
    config: loadConfig({
      NODE_ENV: "test", DATABASE_URL: "postgres://u:p@localhost/db", REDIS_URL: "redis://localhost:6379/0",
      KA_JWT_SECRET: SECRET, KA_ENC_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")}`,
      KA_WEB_ORIGIN: ORIGIN, KA_LINK_SECRET: "l".repeat(32), KA_WEB_URL: ORIGIN, KA_TRUST_PROXY: "1",
    }),
    prisma: { $queryRaw } as unknown as Deps["prisma"],
    redis: redis as unknown as Deps["redis"],
    subscriber: { on: nothing } as unknown as Deps["subscriber"],
    log: { info: nothing, warn: nothing, error: nothing },
  } satisfies Deps;
  const app = createApp(deps);
  /** A request that passes every limiter ends at the 404 of an unknown route. */
  const call = async (ip: string, token?: string) => {
    const r = request(app).get("/api/v2/nope").set("X-Forwarded-For", ip);
    if (token) r.set("Cookie", `ka_at=${token}`);
    return (await r).status;
  };
  const token = (user: string, guest = false) => signAccessToken(deps, user, guest);
  const keys = () => [...counts.keys()].sort();
  return { app, call, token, counts, keys, $queryRaw };
}

describe("the general limit", () => {
  it("a signed-in user passes 300 requests and stops after 1,200", async () => {
    const { call, token, counts, keys } = setup();
    const t = token("u1");
    for (let i = 0; i < 301; i++) expect(await call("10.0.0.1", t), String(i)).toBe(404);
    expect(keys()).toEqual(["ka:rl:api-user:u1"]);
    counts.set("ka:rl:api-user:u1", 1199);
    expect(await call("10.0.0.1", t)).toBe(404);
    expect(await call("10.0.0.2", t)).toBe(429);
  });

  it("a forged, expired or missing token counts by address", async () => {
    const { call, counts, keys } = setup();
    const sign = (secret: string, expiresIn: number) => jwt.sign({ guest: false }, secret, { algorithm: "HS256", subject: "u1", expiresIn });
    const bad = [undefined, "nonsense", sign("another-secret".repeat(3), 900), sign(SECRET, -1), jwt.sign({ guest: false }, "", { algorithm: "none", subject: "u1" })];
    for (const t of bad) expect(await call("10.0.0.1", t)).toBe(404);
    expect(keys()).toEqual(["ka:rl:api:10.0.0.1"]);
    expect(counts.get("ka:rl:api:10.0.0.1")).toBe(bad.length);
    counts.set("ka:rl:api:10.0.0.1", 300);
    for (const t of bad) expect(await call("10.0.0.1", t)).toBe(429);
  });

  it("members behind one address share neither their limits nor the address's", async () => {
    const { call, token, counts } = setup();
    counts.set("ka:rl:api:10.0.0.1", 300);
    counts.set("ka:rl:api-guests:10.0.0.1", 3000);
    counts.set("ka:rl:api-user:u1", 1200);
    expect(await call("10.0.0.1")).toBe(429);
    expect(await call("10.0.0.1", token("u1"))).toBe(429);
    expect(await call("10.0.0.1", token("u2"))).toBe(404);
  });

  it("guests share 3,000 per address, also within one IPv6 network", async () => {
    const { call, token, counts, keys } = setup();
    counts.set("ka:rl:api-guests:10.0.0.1", 2999);
    expect(await call("10.0.0.1", token("g1", true))).toBe(404);
    expect(await call("10.0.0.1", token("g2", true))).toBe(429);
    expect(await call("10.0.0.2", token("g2", true))).toBe(404);
    // A guest over the own limit takes nothing from the others.
    counts.set("ka:rl:api-user:g3", 1200);
    expect(await call("10.0.0.3", token("g3", true))).toBe(429);
    expect(counts.has("ka:rl:api-guests:10.0.0.3")).toBe(false);

    const before = keys().length;
    for (const ip of ["2001:db8:1:2::1", "2001:db8:1:3::1"]) await call(ip, token("g4", true));
    expect(keys()).toHaveLength(before + 2); // one user, one network
  });

  it("the Origin check and the limit come before the body is parsed", async () => {
    const { app, token, counts } = setup();
    const post = (origin?: string) => {
      const r = request(app).post("/api/v2/nope").set("X-Forwarded-For", "10.0.0.1").set("Cookie", `ka_at=${token("u1")}`)
        .set("Content-Type", "application/json");
      if (origin) r.set("Origin", origin);
      return r.send('{"broken');
    };
    expect((await post()).status).toBe(403);
    expect(counts.size).toBe(0);
    expect((await post(ORIGIN)).status).toBe(400);
    counts.set("ka:rl:api-user:u1", 1200);
    expect((await post(ORIGIN)).status).toBe(429);
  });
});

describe("the ping limits", () => {
  const ping = async (app: ReturnType<typeof createApp>, token: string) =>
    (await request(app).get(`/hb/${token}`).set("X-Forwarded-For", "10.0.0.1")).status;

  it("unknown tokens leave one key per address, and a known one never touches it", async () => {
    const { token } = newPingToken();
    const { app, keys, counts, $queryRaw } = setup([token]);
    for (let i = 0; i < 100; i++) expect(await ping(app, newPingToken().token), String(i)).toBe(i < 60 ? 404 : 429);
    expect(keys()).toEqual(["ka:rl:hb-unknown:10.0.0.1"]);
    expect($queryRaw).toHaveBeenCalledTimes(100);

    expect(await ping(app, token)).toBe(200);
    expect(counts.get("ka:rl:hb-unknown:10.0.0.1")).toBe(100);
    expect(keys()).toEqual([`ka:rl:hb:${sha256(token).toString("hex")}`, "ka:rl:hb-unknown:10.0.0.1"].sort());
  });

  it("a known token gets 60, and a ping over the limit isn't written", async () => {
    const { token } = newPingToken();
    const { app, counts, $queryRaw } = setup([token]);
    counts.set(`ka:rl:hb:${sha256(token).toString("hex")}`, 59);
    expect(await ping(app, token)).toBe(200);
    $queryRaw.mockClear();
    expect(await ping(app, token)).toBe(429);
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });
});
