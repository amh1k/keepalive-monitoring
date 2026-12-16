import { describe, expect, it } from "vitest";
import { loadNotifierConfig } from "../../../src/notifier/config.js";

const base = {
  DATABASE_URL: "postgres://x",
  REDIS_URL: "redis://x",
  KA_ENC_KEYS: `1:${Buffer.alloc(32, 7).toString("base64")}`,
  KA_LINK_SECRET: "l".repeat(32),
  KA_WEB_URL: "http://localhost:5173/",
};

describe("config", () => {
  it("lists every missing required name together", () => {
    let msg = "";
    try {
      loadNotifierConfig({});
    } catch (e) {
      msg = (e as Error).message;
    }
    for (const n of ["DATABASE_URL", "REDIS_URL", "KA_ENC_KEYS", "KA_LINK_SECRET", "KA_WEB_URL"]) expect(msg).toContain(n);
  });

  it("applies defaults", () => {
    const c = loadNotifierConfig({ ...base, KA_DEMO_TARGET_URL: "https://target.example.com" });
    expect(c).toMatchObject({
      webUrl: "http://localhost:5173", resendApiUrl: "https://api.resend.com", emailDailyCap: 90,
      emailFrom: "Keepalive <alerts@localhost>", resendApiKey: null, demoWebhookUrl: null, demoTargetHost: "target.example.com",
    });
    expect(c.notifierId).toBeTruthy();
  });

  it("refuses KA_SSRF_ALLOW_CIDRS in production", () => {
    expect(() => loadNotifierConfig({ ...base, NODE_ENV: "production", KA_SSRF_ALLOW_CIDRS: "127.0.0.1/32" })).toThrow(/KA_SSRF_ALLOW_CIDRS/);
    expect(loadNotifierConfig({ ...base, KA_SSRF_ALLOW_CIDRS: "127.0.0.1/32" }).ssrfAllow).toBeDefined();
  });
});
