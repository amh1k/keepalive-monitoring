import { describe, expect, it } from "vitest";
import { RESET_LINK_TTL_S, signLink, verifyLink } from "../../../src/lib/links.js";

const SECRET = "s".repeat(32);
const now = new Date("2026-12-22T10:00:00Z");

describe("signLink and verifyLink", () => {
  it("verifies for its purpose and gives its subject", () => {
    const t = signLink(SECRET, "ack", "inc-1", 3600, now);
    expect(verifyLink(SECRET, "ack", t, now)).toEqual({ ok: true, subject: "inc-1" });
  });

  it("refuses the other purpose", () => {
    const t = signLink(SECRET, "ack", "inc-1", 3600, now);
    expect(verifyLink(SECRET, "verify-email", t, now)).toEqual({ ok: false, reason: "invalid" });
    const v = signLink(SECRET, "verify-email", "ch-1", 3600, now);
    expect(verifyLink(SECRET, "ack", v, now)).toEqual({ ok: false, reason: "invalid" });
  });

  it("refuses any changed character", () => {
    const t = signLink(SECRET, "ack", "inc-1", 3600, now);
    for (const i of [0, 5, t.indexOf(".") + 3, t.length - 1]) {
      const c = t[i] === "A" ? "B" : "A";
      const bad = t.slice(0, i) + c + t.slice(i + 1);
      expect(verifyLink(SECRET, "ack", bad, now).ok).toBe(false);
    }
    expect(verifyLink(SECRET, "ack", "", now)).toEqual({ ok: false, reason: "invalid" });
    expect(verifyLink(SECRET, "ack", "abc", now)).toEqual({ ok: false, reason: "invalid" });
  });

  it("expires", () => {
    const t = signLink(SECRET, "ack", "inc-1", 60, now);
    expect(verifyLink(SECRET, "ack", t, new Date(now.getTime() + 59_000)).ok).toBe(true);
    expect(verifyLink(SECRET, "ack", t, new Date(now.getTime() + 60_000))).toEqual({ ok: false, reason: "expired" });
  });

  it("reset links open only for their purpose", () => {
    const reset = signLink(SECRET, "reset-password", "u:tag", RESET_LINK_TTL_S, now);
    const confirm = signLink(SECRET, "confirm-account", "u:tag", 3600, now);
    expect(verifyLink(SECRET, "reset-password", confirm, now)).toEqual({ ok: false, reason: "invalid" });
    expect(verifyLink(SECRET, "confirm-account", reset, now)).toEqual({ ok: false, reason: "invalid" });
    const after = (s: number) => new Date(now.getTime() + s * 1000);
    expect(verifyLink(SECRET, "reset-password", reset, after(30 * 60 - 1))).toEqual({ ok: true, subject: "u:tag" });
    expect(verifyLink(SECRET, "reset-password", reset, after(30 * 60))).toEqual({ ok: false, reason: "expired" });
  });

  it("refuses another secret", () => {
    const t = signLink(SECRET, "ack", "inc-1", 3600, now);
    expect(verifyLink("t".repeat(32), "ack", t, now)).toEqual({ ok: false, reason: "invalid" });
  });

  it("uses URL-safe characters and no padding", () => {
    for (let i = 0; i < 20; i++) {
      const t = signLink(SECRET, "verify-email", `subject-${"x".repeat(i)}`, 3600, now);
      expect(t).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    }
  });
});
