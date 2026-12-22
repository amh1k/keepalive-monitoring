import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { alertPayloadSchema, noticePayloadSchema, testPayloadSchema } from "../../../src/notifier/payload.js";
import { noticeText, parsePayload } from "../../../src/notifier/senders/common.js";
import { certNotice, row } from "./receivers.js";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../../../proto/testdata/${name}`, import.meta.url), "utf8"));

describe("payload fixtures parse", () => {
  it("parses both fixtures", () => {
    const down = alertPayloadSchema.parse(fixture("alert_payload_down.json"));
    expect(down).toMatchObject({ event: "DOWN", monitor: { name: "Shop API", host: "api.shop.example" }, resolvedAt: null });
    const rec = alertPayloadSchema.parse(fixture("alert_payload_recovered.json"));
    expect(rec.event).toBe("RECOVERED");
    expect(rec.resolvedAt).toBe("2026-12-22T10:03:30Z");
  });

  it("refuses another version or a missing summary", () => {
    const down = fixture("alert_payload_down.json");
    expect(alertPayloadSchema.safeParse({ ...down, v: 2 }).success).toBe(false);
    const { summary: _, ...noSummary } = down;
    expect(alertPayloadSchema.safeParse(noSummary).success).toBe(false);
  });

  it("parses test payloads", () => {
    expect(testPayloadSchema.safeParse({ v: 1, event: "TEST", kind: "test", channelName: "Ops" }).success).toBe(true);
    expect(
      testPayloadSchema.safeParse({
        v: 1, event: "TEST", kind: "verify_email", channelName: "Me", link: "https://v2.example.org/verify-email/x.y",
      }).success,
    ).toBe(true);
    expect(testPayloadSchema.safeParse({ v: 1, event: "TEST", kind: "other", channelName: "x" }).success).toBe(false);
  });

  it("parses the shared certificate fixture", () => {
    const cert = fixture("notice_payload_cert.json");
    expect(noticePayloadSchema.parse(cert)).toEqual(cert);
    expect(parsePayload(row("CERT_EXPIRY"))).toEqual(cert);
    const unknownIssuer = { ...cert, facts: [], data: { ...cert.data, issuer: null } };
    expect(noticePayloadSchema.parse(unknownIssuer)).toEqual(unknownIssuer);
  });

  it("keeps fields added to a notice later", () => {
    const cert = fixture("notice_payload_cert.json");
    const later = {
      ...cert, more: { a: 1 }, monitor: { ...cert.monitor, type: "HTTP" },
      facts: [{ ...cert.facts[0], kind: "date" }], data: { ...cert.data, selfSigned: false, names: ["example.com"] },
    };
    expect(noticePayloadSchema.parse(later)).toEqual(later);
  });

  it("refuses a notice of the wrong shape", () => {
    const cert = fixture("notice_payload_cert.json");
    const { summary: _, ...noSummary } = cert;
    for (const bad of [
      noSummary, [], { ...cert, v: 2 }, { ...cert, facts: "none" }, { ...cert, data: null },
      { ...cert, data: { ...cert.data, daysLeft: "14" } }, { ...cert, data: { ...cert.data, notAfter: "soon" } },
      { ...cert, event: "OTHER" }, { ...cert, event: "REGRESSION" }, fixture("alert_payload_down.json"),
    ]) {
      expect(parsePayload(row("CERT_EXPIRY", bad as object)), JSON.stringify(bad)?.slice(0, 80)).toBeNull();
    }
    expect(parsePayload(row("DOWN", cert))).toBeNull();
  });

  it("titles say how long is left", () => {
    const at = (daysLeft: number, notAfter: string) => {
      const p = fixture("notice_payload_cert.json");
      return noticeText({ ...p, data: { ...p.data, daysLeft, notAfter } }).title;
    };
    expect(at(14, "2027-01-05T10:12:00Z")).toBe("Certificate expires in 14 days · Shop");
    expect(at(1, "2026-12-23T09:00:00Z")).toBe("Certificate expires in 1 day · Shop");
    expect(at(1, "2026-12-22T15:00:00Z")).toBe("Certificate expires in less than 12 hours · Shop");
    expect(noticeText(certNotice({ name: "a\r\nBcc: x" })).title).toBe("Certificate expires in 14 days · a Bcc: x");
  });
});
