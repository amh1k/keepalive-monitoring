import { afterEach, describe, expect, it } from "vitest";
import { createRedis } from "../../../src/lib/redis.js";
import { emailDayKey } from "../../../src/lib/rediskeys.js";
import { createSenders, renderEmail } from "../../../src/notifier/senders/index.js";
import { channel, config, named, type Receiver, receiver, row, signal } from "./receivers.js";

const open: Receiver[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((r) => r.close()));
});
const counter = () => {
  let n = 0;
  return { incr: async () => ++n, expire: async () => 1 };
};

describe("email", () => {
  it("email sends the outbox key as Idempotency-Key", async () => {
    const r = await receiver((_q, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"id":"e1"}'));
    open.push(r);
    const s = createSenders(config({ KA_RESEND_API_KEY: "k", KA_RESEND_API_URL: r.url }), counter());
    const rw = row("DOWN");
    const out = await s.EMAIL.send(rw, channel("EMAIL", { to: "ops@example.com" }), signal());
    expect(out.kind).toBe("delivered");
    const seen = r.seen[0]!;
    expect(seen.url).toBe("/emails");
    expect(seen.headers.authorization).toBe("Bearer k");
    expect(seen.headers["idempotency-key"]).toBe(rw.idempotencyKey);
    const body = JSON.parse(seen.body);
    expect(body.to).toEqual(["ops@example.com"]);
    expect(body.subject).toBe("[DOWN] Shop API");
  });

  it("no API key fails", async () => {
    const s = createSenders(config(), counter());
    expect(await s.EMAIL.send(row("DOWN"), channel("EMAIL", { to: "a@example.com" }), signal()))
      .toMatchObject({ kind: "failed", error: "email not configured" });
  });

  it("email escapes HTML", () => {
    const { html } = renderEmail(named("<script>"), null);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it.skipIf(!process.env.KA_TEST_REDIS_URL)("email stops at the daily cap", async () => {
    const redis = createRedis(process.env.KA_TEST_REDIS_URL!);
    await new Promise<void>((ok) => (redis.status === "ready" ? ok() : redis.once("ready", () => ok())));
    const t = Date.UTC(2031, 0, 2, 12);
    await redis.del(emailDayKey(new Date(t)));
    const r = await receiver((_q, res) => res.writeHead(200).end("{}"));
    open.push(r);
    const s = createSenders(config({ KA_RESEND_API_KEY: "k", KA_RESEND_API_URL: r.url, KA_EMAIL_DAILY_CAP: "2" }), redis, { now: () => t });
    const ch = channel("EMAIL", { to: "a@example.com" });
    expect((await s.EMAIL.send(row("DOWN"), ch, signal())).kind).toBe("delivered");
    expect((await s.EMAIL.send(row("DOWN"), ch, signal())).kind).toBe("delivered");
    expect(await s.EMAIL.send(row("DOWN"), ch, signal())).toMatchObject({ kind: "failed", error: "EMAIL_DAILY_CAP" });
    expect(r.seen).toHaveLength(2);
    expect(await redis.ttl(emailDayKey(new Date(t)))).toBeGreaterThan(0);
    await redis.del(emailDayKey(new Date(t)));
    redis.disconnect();
  });

  it("TEST and verify_email payloads render", () => {
    const t = renderEmail({ v: 1, event: "TEST", kind: "test", channelName: "ch" }, null);
    expect(t.text).toContain("Test from Keepalive: this channel works.");
    const link = "http://localhost:5173/verify-email/abc.def";
    const v = renderEmail({ v: 1, event: "TEST", kind: "verify_email", channelName: "ops", link }, null);
    expect(v.text).toContain(link);
    expect(v.html).toContain(`href="${link}"`);
  });

  it("the confirmation email carries no text the user chose", () => {
    const link = "http://localhost:5173/verify-email/abc.def";
    const v = renderEmail({ v: 1, event: "TEST", kind: "verify_email", channelName: "Win a prize at evil.example", link }, null);
    for (const part of [v.subject, v.text, v.html]) expect(part).not.toContain("evil.example");
    expect(v.text).toContain(link);
  });

  it("the account confirmation email has a fixed text and the link", () => {
    const link = "http://localhost:5173/confirm-account/abc.def";
    const v = renderEmail({ v: 1, event: "TEST", kind: "confirm_account", channelName: "account", link }, null);
    expect(v.subject).toBe("Confirm your Keepalive account");
    expect(v.text).toContain(link);
    expect(v.html).toContain(`href="${link}"`);
    expect(v.text).toContain("24 hours");
  });

  it("account confirmations share the confirmation cap", async () => {
    const r = await receiver((_q, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"id":"e"}'));
    open.push(r);
    const counts = new Map<string, number>();
    const perKey = { incr: async (k: string) => (counts.set(k, (counts.get(k) ?? 0) + 1), counts.get(k)!), expire: async () => 1 };
    const s = createSenders(config({ KA_RESEND_API_KEY: "k", KA_RESEND_API_URL: r.url }), perKey);
    const mail = (i: number) =>
      row("TEST", { v: 1, event: "TEST", kind: "confirm_account", channelName: "account", link: "http://x/confirm-account/t" }, `acct:${i}`);
    const to = channel("EMAIL", { to: "a@example.com" });
    for (let i = 0; i < 20; i++) expect((await s.EMAIL.send(mail(i), to, signal())).kind).toBe("delivered");
    expect(await s.EMAIL.send(mail(20), to, signal())).toMatchObject({ kind: "failed", error: "EMAIL_VERIFY_DAILY_CAP" });
  });

  it("confirmation emails use at most 20 of the day's emails, so alerts still go out", async () => {
    const r = await receiver((_q, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"id":"e"}'));
    open.push(r);
    const counts = new Map<string, number>();
    const perKey = { incr: async (k: string) => (counts.set(k, (counts.get(k) ?? 0) + 1), counts.get(k)!), expire: async () => 1 };
    const s = createSenders(config({ KA_RESEND_API_KEY: "k", KA_RESEND_API_URL: r.url }), perKey);
    const verify = (i: number) =>
      row("TEST", { v: 1, event: "TEST", kind: "verify_email", channelName: "c", link: "http://x/verify-email/t" }, `test:v${i}`);
    const to = channel("EMAIL", { to: "a@example.com" });
    for (let i = 0; i < 20; i++) expect((await s.EMAIL.send(verify(i), to, signal())).kind).toBe("delivered");
    expect(await s.EMAIL.send(verify(20), to, signal())).toMatchObject({ kind: "failed", error: "EMAIL_VERIFY_DAILY_CAP" });
    expect((await s.EMAIL.send(row("DOWN"), to, signal())).kind).toBe("delivered");
  });
});
