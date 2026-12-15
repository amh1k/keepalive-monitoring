import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const valid = {
  DATABASE_URL: "postgres://u:p@localhost/db",
  REDIS_URL: "redis://localhost:6379/0",
  KA_JWT_SECRET: "x".repeat(32),
  KA_ENC_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")}`,
  KA_WEB_ORIGIN: "http://localhost:5173, https://app.example.com/",
};

describe("config", () => {
  it("names every missing variable", () => {
    let message = "";
    try {
      loadConfig({});
    } catch (e) {
      message = (e as Error).message;
    }
    for (const name of ["DATABASE_URL", "REDIS_URL", "KA_JWT_SECRET", "KA_ENC_KEYS", "KA_WEB_ORIGIN"]) {
      expect(message).toContain(name);
    }
  });

  it("names invalid variables too", () => {
    expect(() => loadConfig({ ...valid, KA_JWT_SECRET: "short", PORT: "abc" })).toThrow(/KA_JWT_SECRET.*PORT|PORT.*KA_JWT_SECRET/);
  });

  it("refuses KA_SSRF_ALLOW_CIDRS in production", () => {
    expect(() => loadConfig({ ...valid, NODE_ENV: "production", KA_SSRF_ALLOW_CIDRS: "172.30.0.0/16" })).toThrow(
      /KA_SSRF_ALLOW_CIDRS/,
    );
    const dev = loadConfig({ ...valid, KA_SSRF_ALLOW_CIDRS: "172.30.0.0/16" });
    expect(dev.ssrfAllow?.check("172.30.1.2")).toBe(true);
  });

  it("applies defaults", () => {
    const c = loadConfig(valid);
    expect(c).toMatchObject({
      nodeEnv: "development",
      port: 3000,
      trustProxy: false,
      cookieSecure: true,
      maxMonitorsTotal: 1000,
      webOrigins: ["http://localhost:5173", "https://app.example.com"],
    });
    expect(c.ssrfAllow).toBeUndefined();
    expect(loadConfig({ ...valid, KA_TRUST_PROXY: "1", KA_COOKIE_SECURE: "false" })).toMatchObject({
      trustProxy: 1,
      cookieSecure: false,
    });
  });

  it("config reads KA_TARGET_DENYLIST", () => {
    expect(loadConfig(valid).targetDenylist).toEqual([]);
    expect(loadConfig({ ...valid, KA_TARGET_DENYLIST: "Denied.test, .foo.org" }).targetDenylist).toEqual([
      "denied.test",
      "foo.org",
    ]);
  });
});
