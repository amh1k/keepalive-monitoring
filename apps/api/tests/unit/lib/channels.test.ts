import { describe, expect, it } from "vitest";
import { channelConfigSchemas, isOfficialDiscordUrl, isOfficialSlackUrl, maskTarget } from "../../../src/lib/channels.js";

describe("official hosts", () => {
  it("discord", () => {
    expect(isOfficialDiscordUrl("https://discord.com/api/webhooks/123/abc-_")).toBe(true);
    expect(isOfficialDiscordUrl("https://discordapp.com/api/webhooks/123/abc-_")).toBe(true);
    for (const bad of [
      "http://discord.com/api/webhooks/123/abc",
      "https://discord.com.evil.org/api/webhooks/123/abc",
      "https://evil.org/api/webhooks/1/a",
      "https://discord.com/api/webhooks/1/a?x=1",
      "https://discord.com/api/webhooks/x/a",
      "https://user@discord.com/api/webhooks/1/a",
      "https://discord.com:8443/api/webhooks/1/a",
      "not a url",
    ]) {
      expect(isOfficialDiscordUrl(bad), bad).toBe(false);
    }
  });

  it("slack", () => {
    expect(isOfficialSlackUrl("https://hooks.slack.com/services/T0001/B0001/XXXX")).toBe(true);
    for (const bad of [
      "http://hooks.slack.com/services/T0001/B0001/XXXX",
      "https://hooks.slack.com.evil.org/services/T0001/B0001/XXXX",
      "https://evil.org/services/T0001/B0001/XXXX",
      "https://hooks.slack.com/services/T0001/B0001/XXXX?x=1",
      "https://hooks.slack.com/services/X0001/B0001/XXXX",
      "https://discord.com/api/webhooks/123/abc",
    ]) {
      expect(isOfficialSlackUrl(bad), bad).toBe(false);
    }
  });
});

describe("channel config schemas", () => {
  it("validates email", () => {
    expect(channelConfigSchemas.EMAIL.safeParse({ to: "a@b.co" }).success).toBe(true);
    expect(channelConfigSchemas.EMAIL.safeParse({ to: "nope" }).success).toBe(false);
  });

  it("caps URL length", () => {
    const long = `https://hooks.example.com/${"a".repeat(2048)}`;
    expect(channelConfigSchemas.WEBHOOK.safeParse({ url: long }).success).toBe(false);
    expect(channelConfigSchemas.WEBHOOK.safeParse({ url: "https://hooks.example.com/x" }).success).toBe(true);
  });

  it("refuses unknown keys", () => {
    expect(channelConfigSchemas.DISCORD.safeParse({ url: "https://discord.com/api/webhooks/1/a", x: 1 }).success).toBe(false);
    expect(channelConfigSchemas.EMAIL.safeParse({ to: "a@b.co", url: "https://x.org" }).success).toBe(false);
  });
});

describe("maskTarget", () => {
  it("masks each type", () => {
    expect(maskTarget("DISCORD", { url: "https://discord.com/api/webhooks/123456789/secret-token" })).toBe(
      "discord.com/api/webhooks/1234…/••••",
    );
    expect(maskTarget("SLACK", { url: "https://hooks.slack.com/services/T0001ABC/B0001/XXXX" })).toBe(
      "hooks.slack.com/services/T…/••••",
    );
    expect(maskTarget("EMAIL", { to: "alice@example.com" })).toBe("a•••@example.com");
    expect(maskTarget("WEBHOOK", { url: "https://hooks.example.com/path/secret?token=x" })).toBe(
      "https://hooks.example.com/…",
    );
  });

  it("never shows the secret parts", () => {
    const d = maskTarget("DISCORD", { url: "https://discord.com/api/webhooks/123456789/secret-token" });
    expect(d).not.toContain("56789");
    expect(d).not.toContain("secret");
    const s = maskTarget("SLACK", { url: "https://hooks.slack.com/services/T0001ABC/B0001/XXXX" });
    expect(s).not.toContain("0001");
    expect(s).not.toContain("XXXX");
  });
});
