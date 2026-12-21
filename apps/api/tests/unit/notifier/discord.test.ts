import { afterEach, describe, expect, it } from "vitest";
import { alertLinks } from "../../../src/notifier/links.js";
import { createSenders, renderDiscord } from "../../../src/notifier/senders/index.js";
import { channel, config, fixture, LINK_SECRET, named, type Receiver, receiver, row, signal, WEB } from "./receivers.js";

const open: Receiver[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((r) => r.close()));
});
const noRedis = { incr: async () => 1, expire: async () => 1 };
const cfgLinks = { webUrl: WEB, linkSecret: LINK_SECRET };

describe("discord", () => {
  it("discord escapes markdown and allows no mentions", async () => {
    const p = named("@everyone [x](https://evil)");
    const msg = renderDiscord(p, alertLinks(p, cfgLinks), { demo: false });
    const e = msg.embeds[0]!;
    expect(e.title).toContain("@​everyone");
    expect(e.title).toContain("\\[x\\]\\(https://evil\\)");
    expect(JSON.stringify(msg)).not.toContain("@everyone");
    expect(msg.allowed_mentions.parse).toEqual([]);

    const r = await receiver();
    open.push(r);
    // The official-host rule refuses a local URL, so check the ?wait=true through the trusted demo URL.
    const s = createSenders(config({ KA_DEMO_DISCORD_WEBHOOK_URL: `${r.url}/api/webhooks/1/t` }), noRedis);
    const out = await s.DISCORD.send(row("DOWN"), channel("DISCORD", { demo: true }, { isDemoFeed: true }), signal());
    expect(out.kind).toBe("delivered");
    expect(r.seen[0]!.url.endsWith("?wait=true")).toBe(true);
  });

  it("discord DOWN and RECOVERED embeds", () => {
    const down = fixture("alert_payload_down.json");
    const d = renderDiscord(down, alertLinks(down, cfgLinks), { demo: false }).embeds[0]!;
    expect(d.title).toBe("DOWN · Shop API");
    expect(d.color).toBe(0xff5d4d);
    expect(d.description).toContain("Down in all 3 regions");
    expect(JSON.stringify(d.fields)).toContain("fra, iad, sin of fra, iad, sin");
    expect(d.description).toContain(`[Open incident](${WEB}/app/incidents/`);
    expect(d.description).toContain(`[Acknowledge](${WEB}/ack/`);
    const rec = fixture("alert_payload_recovered.json");
    const r = renderDiscord(rec, alertLinks(rec, cfgLinks), { demo: false }).embeds[0]!;
    expect(r.title).toBe("RECOVERED · Shop API");
    expect(r.color).toBe(0xf3ddaf);
    expect(r.description).toContain("Open incident");
    expect(r.description).not.toContain("Acknowledge");
  });

  it("the demo feed ignores the monitor name and has no ack link", async () => {
    const r = await receiver();
    open.push(r);
    const s = createSenders(config({
      KA_DEMO_DISCORD_WEBHOOK_URL: `${r.url}/demo`, KA_DEMO_TARGET_URL: "https://target.example.com",
    }), noRedis);
    const out = await s.DISCORD.send(row("DOWN", named("buy-pills.example")), channel("DISCORD", { demo: true }, { isDemoFeed: true }), signal());
    expect(out.kind).toBe("delivered");
    expect(r.seen[0]!.url.startsWith("/demo")).toBe(true);
    const body = r.seen[0]!.body;
    expect(body).toContain("Demo target");
    expect(body).toContain("target.example.com");
    expect(body).not.toContain("buy-pills");
    expect(body).not.toContain("/ack/");
  });

  it("with no demo webhook configured, demo rows finish as skipped, not failed", async () => {
    const s = createSenders(config({}), noRedis);
    const out = await s.DISCORD.send(row("DOWN"), channel("DISCORD", { demo: true }, { isDemoFeed: true }), signal());
    expect(out).toEqual({ kind: "skipped", reason: "demo feed off" });
  });

  it("the demo webhook defers the 26th message in a minute", async () => {
    const r = await receiver();
    open.push(r);
    let t = 1_000_000;
    const s = createSenders(config({ KA_DEMO_DISCORD_WEBHOOK_URL: `${r.url}/demo` }), noRedis, { now: () => t });
    const ch = channel("DISCORD", { demo: true }, { isDemoFeed: true });
    for (let i = 0; i < 25; i++) expect((await s.DISCORD.send(row("DOWN"), ch, signal())).kind).toBe("delivered");
    const out = await s.DISCORD.send(row("DOWN"), ch, signal());
    expect(out.kind).toBe("deferred");
    expect(out.kind === "deferred" && out.delayMs).toBeGreaterThan(0);
    expect(r.seen).toHaveLength(25);
    t += 60_000;
    expect((await s.DISCORD.send(row("DOWN"), ch, signal())).kind).toBe("delivered");
  });

  it("rules are checked again at send time", async () => {
    const r = await receiver();
    open.push(r);
    const s = createSenders(config(), noRedis);
    const out = await s.DISCORD.send(row("DOWN"), channel("DISCORD", { url: `${r.url}/api/webhooks/1/t` }), signal());
    expect(out.kind).toBe("failed");
    const w = createSenders(config({}, false), noRedis);
    const out2 = await w.WEBHOOK.send(row("DOWN"), channel("WEBHOOK", { url: `${r.url}/hook` }, { signingSecret: Buffer.alloc(32, 1) }), signal());
    expect(out2.kind).toBe("failed");
    expect(r.seen).toHaveLength(0);
  });

  it("TEST and verify_email payloads render", () => {
    const t = { v: 1 as const, event: "TEST" as const, kind: "test" as const, channelName: "ch" };
    expect(JSON.stringify(renderDiscord(t, null, { demo: false }))).toContain("Test from Keepalive: this channel works.");
  });
});
