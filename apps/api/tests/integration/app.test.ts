import express from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { errorHandler } from "../../src/lib/errors.js";
import { createLogger } from "../../src/lib/log.js";
import { CLOSED_PORT, client, closeOwnerDb, makeApp, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

describeDb("app", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  it("error shapes", async () => {
    const bad = await client(t.app)
      .post("/api/v2/auth/login")
      .set("Content-Type", "application/json")
      .send('{"email": ');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_FAILED");

    const missing = await client(t.app).get("/api/v2/nope");
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: { code: "NOT_FOUND", message: "Not found" } });

    const logged: object[] = [];
    const boom = express();
    boom.use((req, _res, next) => {
      req.id = "req-1";
      req.log = { info() {}, warn() {}, error: (_m, f) => void logged.push(f ?? {}) };
      next();
    });
    boom.get("/boom", () => {
      throw new Error("secret");
    });
    boom.use(errorHandler);
    const res = await request(boom).get("/boom");
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe("INTERNAL");
    expect(res.text).not.toContain("secret");
    expect(logged[0]).toMatchObject({ requestId: "req-1" });
  });

  it("validation errors carry the issues", async () => {
    const res = await client(t.app).post("/api/v2/auth/register").send({ email: "not-an-email", password: "x" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(Array.isArray(res.body.error.details)).toBe(true);
  });

  it("logs one line per request with trace_id", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger({}, (l) => void lines.push(JSON.parse(l)));
    const app = createApp({ ...t.deps, log });
    const requests = () => lines.filter((l) => l.msg === "request");

    const traced = await request(app)
      .get("/api/v2/nope?secret=1")
      .set("traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    expect(requests()[0]).toMatchObject({
      method: "GET",
      path: "/api/v2/nope",
      status: 404,
      request_id: traced.headers["x-request-id"],
      trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
    });
    expect(typeof requests()[0]!.ms).toBe("number");

    await request(app).get("/api/v2/nope");
    await vi.waitFor(() => expect(requests()).toHaveLength(2));
    expect(requests()[1]!.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(requests()[1]!.trace_id).not.toBe("4bf92f3577b34da6a3ce929d0e0e4736");

    await request(app).get("/healthz");
    await new Promise((r) => setTimeout(r, 50));
    expect(requests()).toHaveLength(2);
  });

  it("healthz", async () => {
    const ok = await request(t.app).get("/healthz");
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ db: "ok", redis: "ok" });

    const down = await makeApp({ REDIS_URL: `redis://127.0.0.1:${CLOSED_PORT}/0` });
    try {
      const res = await request(down.app).get("/healthz");
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ db: "ok", redis: "error" });
    } finally {
      await down.close();
    }
  });
});
