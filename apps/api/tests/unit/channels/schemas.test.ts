import { describe, expect, it } from "vitest";
import { createChannelSchema, putPoliciesSchema, updateChannelSchema } from "../../../src/channels/schemas.js";

const ID = "7a1d9c3e-2f4b-4e8a-b6c5-0d1e2f3a4b5c";

describe("schemas", () => {
  it("createChannelSchema accepts each type with its config", () => {
    expect(createChannelSchema.safeParse({ type: "WEBHOOK", name: "Hook", config: { url: "https://h.example/x" } }).success).toBe(true);
    expect(createChannelSchema.safeParse({ type: "EMAIL", name: "Me", config: { to: "a@example.com" } }).success).toBe(true);
  });

  it("createChannelSchema refuses unknown types, extra config keys and names over 100 characters", () => {
    expect(createChannelSchema.safeParse({ type: "TELEGRAM", name: "x", config: { url: "https://t.example" } }).success).toBe(false);
    expect(createChannelSchema.safeParse({ type: "WEBHOOK", name: "x", config: { url: "https://h.example", extra: 1 } }).success).toBe(false);
    expect(createChannelSchema.safeParse({ type: "EMAIL", name: "x", config: { url: "https://h.example" } }).success).toBe(false);
    expect(createChannelSchema.safeParse({ type: "WEBHOOK", name: "x".repeat(101), config: { url: "https://h.example" } }).success).toBe(false);
    expect(createChannelSchema.safeParse({ type: "WEBHOOK", name: "", config: { url: "https://h.example" } }).success).toBe(false);
  });

  it("updateChannelSchema refuses unknown keys", () => {
    expect(updateChannelSchema.safeParse({ type: "EMAIL" }).success).toBe(false);
    expect(updateChannelSchema.safeParse({ enabled: false }).success).toBe(true);
  });

  it("putPoliciesSchema needs events and unique channels", () => {
    expect(putPoliciesSchema.safeParse({ policies: [{ channelId: ID, events: ["DOWN"] }] }).success).toBe(true);
    expect(putPoliciesSchema.safeParse({ policies: [{ channelId: ID, events: [] }] }).success).toBe(false);
    expect(putPoliciesSchema.safeParse({ policies: [{ channelId: ID, events: ["DEGRADED"] }] }).success).toBe(false);
    expect(putPoliciesSchema.safeParse({ policies: [{ channelId: ID, events: ["DOWN", "RECOVERED", "CERT_EXPIRY"] }] }).success).toBe(true);
    expect(putPoliciesSchema.safeParse({ policies: [{ channelId: ID, events: ["REGRESSION"] }] }).success).toBe(true);
    const all = ["DOWN", "RECOVERED", "CERT_EXPIRY", "REGRESSION"];
    expect(putPoliciesSchema.safeParse({ policies: [{ channelId: ID, events: all }] }).success).toBe(true);
    expect(putPoliciesSchema.safeParse({ policies: [{ channelId: ID, events: [...all, "DOWN"] }] }).success).toBe(false);
    expect(putPoliciesSchema.safeParse({ policies: [{ channelId: ID, events: ["REGRESSION", "REGRESSION"] }] }).success).toBe(false);
    expect(putPoliciesSchema.safeParse({ policies: [{ channelId: ID, events: ["DOWN"] }, { channelId: ID, events: ["RECOVERED"] }] }).success).toBe(false);
  });
});
