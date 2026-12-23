import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../../src/app.js";
import { loadConfig } from "../../../src/config.js";
import { sha256 } from "../../../src/lib/tokens.js";
import { newPingToken } from "../../../src/monitors/heartbeats.js";
import { pingLimitKey } from "../../../src/ping/routes.js";

const TOKEN = "AbCdEfGhIjKlMnOpQrSt_-";

/** The app with Redis down and a database that answers `rows` (or throws). */
function setup(query: () => Promise<unknown[]> = async () => [{ monitor_id: "m1" }]) {
  const $queryRaw = vi.fn((sql: TemplateStringsArray, ...values: unknown[]) => (void sql, void values, query()));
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
      KA_WEB_ORIGIN: "http://localhost:5173",
      KA_LINK_SECRET: "l".repeat(32),
      KA_WEB_URL: "http://localhost:5173",
    }),
    prisma: { $queryRaw } as unknown as Deps["prisma"],
    redis: { call: down, ping: down, publish: down } as unknown as Deps["redis"],
    subscriber: { on() {} } as unknown as Deps["subscriber"],
    log: { info: record, warn: record, error: record },
  });
  return { app, $queryRaw, lines };
}

describe("ping tokens", () => {
  it("are 22 base64url characters of 16 random bytes", () => {
    const a = newPingToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a.hash).toEqual(sha256(a.token));
    expect(a.token.startsWith(a.prefix)).toBe(true);
    expect(a.prefix).toHaveLength(6);
    expect(newPingToken().token).not.toBe(a.token);
  });

  it("the limit counts by hash, the same for every action", () => {
    const hex = sha256(TOKEN).toString("hex");
    for (const path of [`/${TOKEN}`, `/${TOKEN}/`, `/${TOKEN}/start`, `/${TOKEN}/FAIL/`]) expect(pingLimitKey({ path })).toBe(hex);
  });
});

describe("the ping route", () => {
  // express-rate-limit reports the missing Redis on the console.
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  afterEach(() => void quiet.mockClear());

  it("answers GET, HEAD and POST while Redis is down, with one lookup and one write each", async () => {
    for (const method of ["get", "head", "post"] as const) {
      const { app, $queryRaw } = setup();
      const res = await request(app)[method](`/hb/${TOKEN}`);
      expect(res.status, method).toBe(200);
      if (method !== "head") expect(res.text).toBe("OK");
      expect($queryRaw).toHaveBeenCalledTimes(2);
      expect($queryRaw.mock.calls.map(([sql]) => /SELECT|UPDATE/.exec(sql.join())?.[0])).toEqual(["SELECT", "UPDATE"]);
      for (const c of $queryRaw.mock.calls) expect(c).toContainEqual(sha256(TOKEN));
    }
  });

  it("sets no-store and nothing for browsers", async () => {
    const { app } = setup();
    const res = await request(app).post(`/hb/${TOKEN}`).set("Origin", "https://evil.test").set("Cookie", "ka_at=x")
      .set("Content-Type", "application/json").send('{"broken');
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
    expect((await request(app).get(`/hb/${TOKEN}`).set("If-None-Match", "*")).status).toBe(200);
  });

  it("takes any case in the path but keeps the token's, and one trailing slash", async () => {
    for (const path of [`/HB/${TOKEN}`, `/hb/${TOKEN}/`, `/hb/${TOKEN}/Start`, `/hb/${TOKEN}/fail/`, `/hb/${TOKEN}?x=1`]) {
      const { app, $queryRaw } = setup();
      expect((await request(app).get(path)).status, path).toBe(200);
      expect($queryRaw.mock.calls[0]).toContainEqual(sha256(TOKEN));
    }
  });

  it("malformed is 404 without a query, with the body of an unknown token", async () => {
    const unknown = await request(setup(async () => []).app).get(`/hb/${TOKEN}`);
    expect([unknown.status, unknown.text]).toEqual([404, "Not found"]);
    const { app, $queryRaw } = setup();
    for (const path of ["/hb", "/hb/", "/hb/short", `/hb/${TOKEN}x`, `/hb/${TOKEN}/stop`, `/hb/${TOKEN}/start/x`, `/hb//${TOKEN}`, "/hb/%zz"]) {
      const res = await request(app).get(path);
      expect([res.status, res.text, res.headers["cache-control"]], path).toEqual([404, "Not found", "no-store"]);
    }
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it("other methods are 405", async () => {
    const { app, $queryRaw } = setup();
    for (const method of ["put", "patch", "delete", "options"] as const) {
      const res = await request(app)[method](`/hb/${TOKEN}`);
      expect(res.status, method).toBe(405);
      expect(res.headers.allow).toBe("GET, HEAD, POST");
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it("any database error is 503", async () => {
    const { app, lines } = setup(() => Promise.reject(new Error("deadlock detected")));
    for (const path of [`/hb/${TOKEN}`, `/hb/${TOKEN}/start`]) {
      const res = await request(app).get(path);
      expect([res.status, res.headers["cache-control"]]).toEqual([503, "no-store"]);
      expect(res.text).not.toContain("deadlock");
    }
    expect(JSON.stringify(lines)).not.toContain(TOKEN);
  });

  it("the token is in no log line, also with extra slashes", async () => {
    const { app, lines } = setup();
    const paths = [`/hb/${TOKEN}`, `/HB/${TOKEN}/fail`, `/hb/${TOKEN}/`, `/hb//${TOKEN}`, `//hb/${TOKEN}`, `/hb/${TOKEN}/x`];
    const server = createServer(app).listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      for (const path of paths) await raw(port, `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      const requests = () => lines.filter((l) => (l as unknown[])[0] === "request");
      await vi.waitFor(() => expect(requests()).toHaveLength(paths.length));
      expect(requests().map((l) => (l as [string, { path: string }])[1].path)).toEqual([
        "/hb/[token]", "/HB/[token]/fail", "/hb/[token]/", "/hb/[token]", "/hb/[token]", "/hb/[token]/x",
      ]);
      expect(JSON.stringify(lines)).not.toContain(TOKEN);
    } finally {
      server.close();
    }
  });

  it("answers before a body arrives, with and without Expect", async () => {
    const { app } = setup();
    const server = createServer(app).listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      for (const expectHeader of ["", "Expect: 100-continue\r\n"]) {
        // 50 MB are announced and never sent.
        const text = await raw(port, `POST /hb/${TOKEN} HTTP/1.1\r\nHost: x\r\n${expectHeader}Content-Length: 50000000\r\n\r\n`);
        expect(text).toMatch(/HTTP\/1\.1 200 OK/);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

/** Sends the bytes and returns what came back up to the end of the final answer's headers. */
function raw(port: number, head: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(head));
    socket.setTimeout(3000, () => socket.destroy(new Error(`no answer: ${got}`)));
    socket.on("error", reject);
    socket.on("data", (d) => {
      got += String(d);
      if (/HTTP\/1\.1 [2-5]\d\d [^]*\r\n\r\n/.test(got)) {
        socket.destroy();
        resolve(got);
      }
    });
  });
}
