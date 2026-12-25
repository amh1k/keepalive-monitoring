import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../../src/app.js";
import { loadConfig } from "../../../src/config.js";
import type { Logger } from "../../../src/lib/log.js";
import { redactPath } from "../../../src/lib/redact.js";

/** The app with a database and Redis that are down: enough to answer a bad link. */
function appWithLog(log: Logger) {
  const down = () => Promise.reject(new Error("down"));
  return createApp({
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
    prisma: {} as Deps["prisma"],
    redis: { call: down, ping: down } as unknown as Deps["redis"],
    subscriber: { on() {} } as unknown as Deps["subscriber"],
    log,
  });
}

describe("ack and ping tokens are not logged", () => {
  it("redactPath hides the token and nothing else", () => {
    expect(redactPath("/api/v2/ack/abc")).toBe("/api/v2/ack/[token]");
    expect(redactPath("/API/v2/Ack/abc")).toBe("/API/v2/Ack/[token]");
    expect(redactPath("/hb/abc")).toBe("/hb/[token]");
    expect(redactPath("/hb/abc/fail")).toBe("/hb/[token]/fail");
    expect(redactPath("/HB/abc/start")).toBe("/HB/[token]/start");
    for (const path of ["/", "/healthz", "/api/v2/monitors/abc", "/api/v2/incidents/abc/ack", "/hb", "/hbx/abc"]) {
      expect(redactPath(path)).toBe(path);
    }
  });

  it("the request log carries the redacted path", async () => {
    const lines: { msg: string; fields?: object }[] = [];
    const record = (msg: string, fields?: object) => void lines.push({ msg, fields });
    const app = appWithLog({ info: record, warn: record, error: record });

    for (const path of ["/api/v2/ack/secret-link?x=1", "/API/v2/Ack/secret-link", "/hb/secret-link/fail"]) await request(app).get(path);

    const requests = () => lines.filter((l) => l.msg === "request");
    await vi.waitFor(() => expect(requests()).toHaveLength(3));
    expect(requests().map((l) => (l.fields as { path: string }).path)).toEqual([
      "/api/v2/ack/[token]", "/API/v2/Ack/[token]", "/hb/[token]/fail",
    ]);
    expect(JSON.stringify(lines)).not.toContain("secret-link");
  });
});
