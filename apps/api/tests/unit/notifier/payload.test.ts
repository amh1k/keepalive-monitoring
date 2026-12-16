import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { alertPayloadSchema, testPayloadSchema } from "../../../src/notifier/payload.js";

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
});
