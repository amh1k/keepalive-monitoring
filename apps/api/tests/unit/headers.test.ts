import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../src/app.js";
import { signAccessToken } from "../../src/auth/service.js";
import { loadConfig } from "../../src/config.js";

const ORIGIN = "http://localhost:5173";
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const PAGE_CSP =
  "default-src 'none'; style-src 'self'; font-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MONITOR = "0198c1f0-0000-7000-8000-000000000001";

// express-rate-limit reports the missing Redis on the console.
const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
afterAll(() => void quiet.mockRestore());

const nothing = () => {};
const deps = {
  config: loadConfig({
    NODE_ENV: "test", DATABASE_URL: "postgres://u:p@localhost/db", REDIS_URL: "redis://localhost:6379/0",
    KA_JWT_SECRET: "x".repeat(32), KA_ENC_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")}`,
    KA_WEB_ORIGIN: ORIGIN, KA_LINK_SECRET: "l".repeat(32), KA_WEB_URL: ORIGIN,
  }),
  prisma: {
    $queryRaw: async () => [],
    monitors: { count: async () => 1 },
  } as unknown as Deps["prisma"],
  redis: { call: async () => { throw new Error("no redis"); }, get: async () => null, ping: async () => "PONG" } as unknown as Deps["redis"],
  subscriber: { on: nothing, subscribe: async () => 1, unsubscribe: async () => 1 } as unknown as Deps["subscriber"],
  log: { info: nothing, warn: nothing, error: nothing },
} satisfies Deps;
const app = createApp(deps);

describe("security headers", () => {
  it("are on every kind of answer", async () => {
    const answers = {
      health: [200, await request(app).get("/healthz")],
      unknown: [404, await request(app).get("/api/v2/nope")],
      outside: [404, await request(app).get("/nope")],
      signedOut: [401, await request(app).get("/api/v2/monitors")],
      otherSite: [403, await request(app).post("/api/v2/monitors").set("Origin", "https://evil.test")],
      preflight: [204, await request(app).options("/api/v2/monitors").set("Origin", ORIGIN).set("Access-Control-Request-Method", "POST")],
      badJson: [400, await request(app).post("/api/v2/auth/login").set("Origin", ORIGIN).type("json").send("{")],
      ping: [404, await request(app).get("/hb/nope")],
      deploy: [401, await request(app).post("/api/v2/deploys").send({})],
    } as const;
    for (const [name, [status, res]] of Object.entries(answers)) {
      expect(res.status, name).toBe(status);
      expect(res.headers["x-content-type-options"], name).toBe("nosniff");
      expect(res.headers["content-security-policy"], name).toBe(API_CSP);
      expect(res.headers["strict-transport-security"], name).toBeUndefined();
    }
  });

  it("leave the status pages their own policy", async () => {
    for (const [path, status] of [["/s/nobody", 404], ["/s/%zz", 404], ["/s/acme/", 301], ["/s", 404]] as const) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(status);
      expect(res.headers["content-security-policy"], path).toBe(PAGE_CSP);
      expect(res.headers["x-content-type-options"], path).toBe("nosniff");
    }
    const post = await request(app).post("/s/acme");
    expect([post.status, post.headers["content-security-policy"]]).toEqual([405, PAGE_CSP]);
  });

  describe("the live stream", () => {
    let server: Server;
    beforeAll(async () => {
      server = createServer(app);
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    });
    afterAll(() => {
      server.closeAllConnections();
      server.close();
    });

    it("still opens", async () => {
      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2/live?monitors=${MONITOR}`, {
        signal: ac.signal, headers: { Cookie: `ka_at=${signAccessToken(deps, "u1", false)}`, Origin: ORIGIN },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.headers.get("content-security-policy")).toBe(API_CSP);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const reader = res.body!.getReader();
      let text = "";
      while (!text.includes("event: ready")) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      expect(text).toContain("event: ready");
      ac.abort();
    });
  });
});
