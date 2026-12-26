import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const valid = {
  DATABASE_URL: "postgres://u:p@localhost/db",
  REDIS_URL: "redis://localhost:6379/0",
  KA_JWT_SECRET: "x".repeat(32),
  KA_ENC_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")}`,
  KA_WEB_ORIGIN: "http://localhost:5173, https://app.example.com/",
  KA_LINK_SECRET: "l".repeat(32),
  KA_WEB_URL: "https://example.org/",
};

describe("config", () => {
  it("names every missing variable", () => {
    let message = "";
    try {
      loadConfig({});
    } catch (e) {
      message = (e as Error).message;
    }
    for (const name of ["DATABASE_URL", "REDIS_URL", "KA_JWT_SECRET", "KA_ENC_KEYS", "KA_WEB_ORIGIN", "KA_LINK_SECRET", "KA_WEB_URL"]) {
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

  it("config reads the M4 variables", () => {
    const { KA_LINK_SECRET: _l, KA_WEB_URL: _w, ...withoutM4 } = valid;
    expect(() => loadConfig(withoutM4)).toThrow(/KA_LINK_SECRET.*KA_WEB_URL/);
    expect(() => loadConfig({ ...valid, KA_LINK_SECRET: "x".repeat(31) })).toThrow(/KA_LINK_SECRET/);
    expect(() => loadConfig({ ...valid, KA_WEB_URL: "ftp://x" })).toThrow(/KA_WEB_URL/);
    const c = loadConfig(valid);
    expect(c.webUrl).toBe("https://example.org");
    expect(c.demo).toEqual({ targetUrl: null, expiredUrl: null, publicUrl: "https://www.cloudflare.com/", maxSessions: 50, sessionsPerIp: 3 });
    expect(c.fastLaneMonthlyCap).toBe(100_000);
    const d = loadConfig({
      ...valid,
      KA_DEMO_TARGET_URL: "https://target.example.org/",
      KA_DEMO_EXPIRED_URL: "https://expired.target.example.org:8443",
      KA_MAX_DEMO_SESSIONS: "3",
      KA_FAST_LANE_MONTHLY_CAP: "10",
    });
    expect(d.demo).toMatchObject({
      targetUrl: "https://target.example.org",
      expiredUrl: "https://expired.target.example.org:8443",
      maxSessions: 3,
    });
    expect(d.fastLaneMonthlyCap).toBe(10);
  });

  it("MCP is off unless KA_MCP is on", () => {
    expect(loadConfig(valid).mcp).toBe(false);
    for (const [value, mcp] of [["", false], ["true", false], ["on", true]] as const) {
      expect(loadConfig({ ...valid, KA_MCP: value, KA_API_URL: "https://api.example.org" }).mcp, value).toBe(mcp);
    }
  });

  it("writing and registration are off unless they and KA_MCP are on", () => {
    const mcp = { ...valid, KA_MCP: "on", KA_API_URL: "https://api.example.org" };
    expect(loadConfig(mcp)).toMatchObject({ mcpWrite: false, mcpRegistration: false });
    expect(loadConfig({ ...mcp, KA_MCP_WRITE: "on" })).toMatchObject({ mcpWrite: true, mcpRegistration: false });
    expect(loadConfig({ ...mcp, KA_MCP_REGISTRATION: "on" })).toMatchObject({ mcpWrite: false, mcpRegistration: true });
    expect(loadConfig({ ...mcp, KA_MCP_WRITE: "true", KA_MCP_REGISTRATION: "1" })).toMatchObject({ mcpWrite: false, mcpRegistration: false });
    expect(loadConfig({ ...mcp, KA_MCP: "", KA_MCP_WRITE: "on", KA_MCP_REGISTRATION: "on" })).toMatchObject({ mcpWrite: false, mcpRegistration: false });
  });

  it("MCP needs the API's address, written as a browser writes it", () => {
    for (const url of ["", "api.example.org", "https://api.example.org/v2", "https://API.example.org", "https://api.example.org:443", "https://u@api.example.org"]) {
      expect(() => loadConfig({ ...valid, KA_MCP: "on", KA_API_URL: url }), url).toThrow("KA_MCP=on needs KA_API_URL");
    }
    expect(loadConfig({ ...valid, KA_MCP: "on", KA_API_URL: "http://localhost:3000/" }).apiUrl).toBe("http://localhost:3000");
  });

  it("config reads the M5 variables", () => {
    expect(loadConfig(valid)).toMatchObject({ statusUrl: null, portChecks: false });
    expect(loadConfig({ ...valid, KA_STATUS_URL: "", KA_PORT_CHECKS: "" })).toMatchObject({ statusUrl: null, portChecks: false });
    expect(loadConfig({ ...valid, KA_STATUS_URL: "https://status.example.org/", KA_PORT_CHECKS: "on" })).toMatchObject({
      statusUrl: "https://status.example.org",
      portChecks: true,
    });
    expect(loadConfig({ ...valid, KA_PORT_CHECKS: "true" }).portChecks).toBe(false);
    expect(() => loadConfig({ ...valid, KA_STATUS_URL: "status.example.org" })).toThrow(/KA_STATUS_URL/);
  });
});
