import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { remembered, toAccuracy } from "../../../src/accuracy/routes.js";
import { createApp, type Deps } from "../../../src/app.js";
import { loadConfig } from "../../../src/config.js";

const PATH = "/api/v2/accuracy";
const ORIGIN = "http://localhost:5173";
const ROW = {
  since: new Date("2026-10-01T10:00:00Z"), sessions: 5, found: 19, missed: 1, excluded: 3, medianMs: 34_000.5, slowestMs: 71_234,
  recoveries: 18, recoveryMedianMs: 28_000, heldBack: 40, falseAlerts: 2,
};

/** The app with Redis down and `load` as the answer of the database. */
function setup(load: () => Promise<unknown[]> = async () => [ROW]) {
  const query = vi.fn(load);
  const down = () => Promise.reject(new Error("redis is down"));
  const quiet = () => {};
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
    prisma: {
      $executeRaw: async () => 1,
      $queryRaw: query,
      $transaction: (work: Promise<unknown>[]) => Promise.all(work),
    } as unknown as Deps["prisma"],
    redis: { call: down, ping: down, publish: down, get: down } as unknown as Deps["redis"],
    subscriber: { on() {} } as unknown as Deps["subscriber"],
    log: { info: quiet, warn: quiet, error: quiet },
  });
  return { app, query };
}

describe("toAccuracy", () => {
  it("hides times below 20 outages or 5 sessions; missed outages count, excluded ones don't", () => {
    expect(toAccuracy(ROW)).toEqual({
      since: "2026-10-01T10:00:00.000Z", sessions: 5, enough: true,
      outages: { found: 19, missed: 1, excluded: 3, medianMs: 34_001, slowestMs: 71_234 },
      recovery: { count: 18, medianMs: 28_000 }, heldBack: 40, falseAlerts: 2,
    });
    for (const few of [{ ...ROW, found: 18, excluded: 900 }, { ...ROW, sessions: 4 }]) {
      const a = toAccuracy(few);
      expect(a.enough).toBe(false);
      expect([a.outages.medianMs, a.outages.slowestMs, a.recovery.medianMs]).toEqual([null, null, null]);
      expect(a.outages.missed).toBe(1);
    }
  });
});

describe("remembered", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("asks once for parallel and later callers, and again after 60 s", async () => {
    let n = 0;
    const load = vi.fn(async () => ++n);
    const get = remembered(load, 60_000, 8000);
    expect(await Promise.all([get(), get(), get()])).toEqual([1, 1, 1]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(await get()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await get()).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("doesn't remember an error", async () => {
    const load = vi.fn<() => Promise<number>>().mockRejectedValueOnce(new Error("down")).mockResolvedValue(7);
    const get = remembered(load, 60_000, 8000);
    const both = await Promise.allSettled([get(), get()]);
    expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await get()).toBe(7);
  });

  it("gives up on a load that hangs, and its late answer changes nothing", async () => {
    let finish = (_: number) => {};
    const load = vi.fn<() => Promise<number>>().mockReturnValueOnce(new Promise((ok) => (finish = ok))).mockResolvedValue(2);
    const get = remembered(load, 60_000, 8000);
    const first = expect(get()).rejects.toMatchObject({ status: 503 });
    await vi.advanceTimersByTimeAsync(8000);
    await first;
    expect(await get()).toBe(2);
    finish(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(await get()).toBe(2);
  });
});

describe("GET /api/v2/accuracy", () => {
  // express-rate-limit reports the missing Redis on the console.
  const quiet = vi.spyOn(console, "error");
  beforeAll(() => void quiet.mockImplementation(() => {}));
  afterAll(() => quiet.mockRestore());

  it("answers anyone, with nothing about the visitor in the cached answer", async () => {
    const { app, query } = setup();
    const res = await request(app).get(PATH).set("Origin", ORIGIN);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(toAccuracy(ROW));
    expect(res.headers["cache-control"]).toBe("public, max-age=60");
    expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(res.headers.vary).toContain("Origin");
    for (const h of ["set-cookie", "x-request-id", "ratelimit", "ratelimit-policy"]) expect(res.headers[h], h).toBeUndefined();
    await Promise.all([1, 2, 3].map(() => request(app).get(PATH)));
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("an error isn't cached anywhere and says nothing about its cause", async () => {
    let fail = true;
    const { app } = setup(async () => {
      if (fail) throw new Error("secret detail");
      return [ROW];
    });
    const res = await request(app).get(PATH);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.text).not.toContain("secret detail");
    fail = false;
    expect((await request(app).get(PATH)).status).toBe(200);
  });
});
