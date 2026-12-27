import { afterEach, describe, expect, it } from "vitest";
import { createRedis } from "../../../src/lib/redis.js";
import { emailDayKey } from "../../../src/lib/rediskeys.js";
import { createSenders, renderEmail, renderEmailNotice } from "../../../src/notifier/senders/index.js";
import { certNotice, channel, config, missed, MONITOR_URL, named, type Receiver, receiver, row, signal } from "./receivers.js";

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

  it("renders a missed run without a host line", () => {
    const down = renderEmail(missed(), null);
    expect(down.subject).toBe("[DOWN] Nightly backup");
    expect(down.text).toBe([
      "DOWN · Nightly backup", "", "No ping by 03:05 UTC. The job may not have run, or it stopped before the ping.", "",
      "Since: 2026-12-22 03:05:03 UTC", "",
    ].join("\n"));
    expect(renderEmail(missed("RECOVERED"), null).text).toBe([
      "RECOVERED · Nightly backup", "", "Pinged again at 03:41 UTC, after 36 minutes.", "", "Resolved: 2026-12-22 03:41:02 UTC", "",
    ].join("\n"));
    for (const e of ["DOWN", "RECOVERED"] as const) expect(renderEmail(missed(e), null).html).not.toMatch(/Host|Regions|\bhb\b/);
    // An HTTP outage reads as before.
    expect(renderEmail(named("x"), null).text)
      .toContain("Regions failing: fra, iad, sin of fra, iad, sin\nSince: 2026-12-22 10:00:20 UTC\nHost: api.shop.example");
    expect(renderEmail(named("x", "RECOVERED"), null).text).toContain("Resolved: 2026-12-22 10:03:30 UTC\nHost: api.shop.example");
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

  it("renders each account mail", () => {
    const link = "http://localhost:5173/reset-password/abc.def";
    const typed = "Win a prize at evil.example";
    const base = { v: 1, event: "TEST", channelName: typed } as const;
    const reset = renderEmail({ ...base, kind: "reset_password", link }, null);
    expect(reset.subject).toBe("Reset your Keepalive password");
    expect(reset.text).toContain(link);
    expect(reset.html).toContain(`href="${link}"`);
    for (const part of ["30 minutes", "used once", "signs out every device", "If you didn't ask for this"]) {
      expect(reset.text).toContain(part);
      expect(reset.html).toContain(part);
    }

    const provider = (providers: ("github" | "google")[]) => renderEmail({ ...base, kind: "reset_provider_only", providers }, null);
    expect(provider(["github"]).subject).toBe("Sign in to Keepalive with GitHub");
    expect(provider(["github"]).text).not.toContain("Google");
    expect(provider(["google"]).text).toContain("signs in with Google");
    expect(provider(["google", "github"]).text).toContain("GitHub or Google");
    expect(provider(["github"]).text).toContain("no password");

    const changed = renderEmail({ ...base, kind: "password_changed" }, null);
    expect(changed.subject).toBe("Your Keepalive password was changed");
    expect(changed.text).toContain("every device was signed out");
    expect(changed.text).toContain("sign-in page");

    for (const m of [provider(["github"]), changed]) expect(m.text + m.html).not.toMatch(/https?:|href/);
    for (const m of [reset, provider(["github"]), changed]) {
      expect(m.subject + m.text + m.html).not.toContain("evil.example");
      expect(m.subject + m.text).not.toContain("TEST");
    }
  });

  it("the changed-password mail lists what still gives access", () => {
    const link = "http://localhost:5173/app/settings";
    const mail = (more: object) =>
      renderEmail({ v: 1, event: "TEST", kind: "password_changed", channelName: "evil.example", ...more }, null);
    const all = mail({ providers: ["google", "github"], apiTokens: 2, link });
    for (const part of [all.text, all.html]) {
      expect(part).toContain("GitHub and Google are still linked and can sign in to this account. 2 API tokens still work; they can only record deploys.");
      expect(part).not.toContain("evil.example");
    }
    expect(all.text).toContain(`If you don't recognise one of these, sign in and remove it in Settings: ${link}`);
    expect(all.html).toContain(`<a href="${link}">Settings</a>`);
    const one = mail({ providers: ["github"], link }).text;
    expect(one).toContain("GitHub is still linked and can sign in to this account.");
    expect(one).not.toContain("API token");
    const token = mail({ apiTokens: 1, link }).text;
    expect(token).toContain("1 API token still works; it can only record deploys.");
    expect(token).not.toContain("linked");
    expect(mail({ apiTokens: 1, readTokens: 1, link }).text).toContain("1 API token still works; it can read your monitors, incidents and deploys.");
    expect(mail({ apiTokens: 3, readTokens: 2, link }).text)
      .toContain("3 API tokens still work; 2 of them can read your monitors, incidents and deploys.");
    // Queued by an API that didn't list anything, or nothing to list.
    expect(mail({}).text).not.toMatch(/still|Settings/);
  });

  it("an account mail without its link or providers is not sent and takes nothing from the caps", async () => {
    const r = await receiver();
    open.push(r);
    let counted = 0;
    const s = createSenders(config({ KA_RESEND_API_KEY: "k", KA_RESEND_API_URL: r.url }), { incr: async () => ++counted, expire: async () => 1 });
    for (const kind of ["reset_password", "confirm_account", "verify_email", "reset_provider_only"]) {
      const rw = row("TEST", { v: 1, event: "TEST", kind, channelName: "account" });
      expect(await s.EMAIL.send(rw, channel("EMAIL", { to: "a@example.com" }), signal())).toEqual({ kind: "failed", error: "invalid payload" });
    }
    expect(r.seen).toHaveLength(0);
    expect(counted).toBe(0);
  });

  describe("reset caps", () => {
    const to = channel("EMAIL", { to: "a@example.com" });
    const mail = (kind: string, i: number) => row("TEST", {
      v: 1, event: "TEST", kind, channelName: "account",
      ...(kind === "reset_provider_only" ? { providers: ["github"] } : kind === "password_changed" ? {} : { link: "http://x/t" }),
    }, `acct:${kind}:${i}`);
    async function setup(over: Record<string, string> = {}, broken = false) {
      const r = await receiver((_q, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"id":"e"}'));
      open.push(r);
      const counts = new Map<string, number>();
      const incr = async (k: string) => {
        if (broken) throw new Error("redis down");
        counts.set(k, (counts.get(k) ?? 0) + 1);
        return counts.get(k)!;
      };
      const s = createSenders(config({ KA_RESEND_API_KEY: "k", KA_RESEND_API_URL: r.url, ...over }), { incr, expire: async () => 1 });
      return (kind: string, i: number) => s.EMAIL.send(mail(kind, i), to, signal());
    }

    it("reset mails have their own daily cap", async () => {
      const send = await setup();
      for (let i = 0; i < 20; i++) {
        expect((await send(i % 2 ? "reset_provider_only" : "reset_password", i)).kind).toBe("delivered");
      }
      for (const kind of ["reset_password", "reset_provider_only"]) {
        expect(await send(kind, 20)).toEqual({ kind: "failed", error: "EMAIL_RESET_DAILY_CAP" });
      }
      expect((await send("confirm_account", 0)).kind).toBe("delivered");
      expect((await send("password_changed", 0)).kind).toBe("delivered");
    });

    it("reset and changed-password mails count toward the day's total", async () => {
      const send = await setup({ KA_EMAIL_DAILY_CAP: "2" });
      expect((await send("reset_password", 0)).kind).toBe("delivered");
      expect((await send("password_changed", 0)).kind).toBe("delivered");
      expect(await send("reset_password", 1)).toEqual({ kind: "failed", error: "EMAIL_DAILY_CAP" });
      expect(await send("password_changed", 1)).toEqual({ kind: "failed", error: "EMAIL_DAILY_CAP" });
    });

    it("resets still go out when Redis is down", async () => {
      const send = await setup({}, true);
      for (let i = 0; i < 21; i++) expect((await send("reset_password", i)).kind).toBe("delivered");
    });
  });

  describe("changes by connected apps", () => {
    const change = (over: object = {}) => ({ at: "2026-12-26T14:05:00.000Z", app: "claude.ai", monitorId: "m1", monitor: "Shop <API>", what: ["paused", "intervalS"], ...over });
    const payload = (over: object = {}) => ({
      v: 1, event: "TEST", kind: "app_changes", channelName: "account", link: "https://kalive.test/app/settings#app-changes", changes: [change()], ...over,
    });

    it("the text is ours, with the user's name of the monitor and the app's host", () => {
      const m = renderEmail(payload({ changes: [change(), change({ app: null, monitor: null, what: ["target", "name"] })], more: 13 }) as never, null);
      expect(m.text).toContain("claude.ai: Shop <API>: paused, checked less often");
      expect(m.text).toContain("an app with an unverified name: a monitor that an app named: address changed, renamed");
      expect(m.text).toContain("and 13 more");
      expect(m.text).toContain("https://kalive.test/app/settings#app-changes");
      expect(m.html).toContain("Shop &lt;API&gt;");
      expect(m.html).not.toContain("<API>");
    });

    async function setup(over: Record<string, string> = {}) {
      const r = await receiver((_q, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"id":"e"}'));
      open.push(r);
      const counts = new Map<string, number>();
      const incr = async (k: string) => (counts.set(k, (counts.get(k) ?? 0) + 1), counts.get(k)!);
      const now = Date.UTC(2031, 0, 2, 23, 0);
      const s = createSenders(config({ KA_RESEND_API_KEY: "k", KA_RESEND_API_URL: r.url, ...over }), { incr, expire: async () => 1 }, { now: () => now });
      const send = (p: object, i = 0) => s.EMAIL.send(row("TEST", p, `acct:changes:${i}`), channel("EMAIL", { to: "a@example.com" }), signal());
      return { send, r };
    }
    const nextDay = { kind: "deferred", delayMs: 3_600_000 + 60_000 };

    it("wait for the next UTC day when their share of 30 is used", async () => {
      const { send, r } = await setup();
      for (let i = 0; i < 30; i++) expect((await send(payload(), i)).kind).toBe("delivered");
      expect(await send(payload(), 30)).toEqual(nextDay);
      expect(r.seen).toHaveLength(30);
      expect((await send({ v: 1, event: "TEST", kind: "password_changed", channelName: "account" })).kind).toBe("delivered");
    });

    it("wait too when the day's total is used, while other mail fails", async () => {
      const { send } = await setup({ KA_EMAIL_DAILY_CAP: "1" });
      expect((await send(payload())).kind).toBe("delivered");
      expect(await send(payload(), 1)).toEqual(nextDay);
      expect(await send({ v: 1, event: "TEST", kind: "password_changed", channelName: "account" })).toEqual({ kind: "failed", error: "EMAIL_DAILY_CAP" });
    });

    it("are not sent when incomplete or with a word that isn't ours", async () => {
      const { send, r } = await setup();
      for (const p of [payload({ changes: [] }), payload({ changes: undefined }), payload({ link: undefined }), payload({ changes: [change({ what: ["Click here"] })] }),
        payload({ changes: Array.from({ length: 21 }, () => change()) })]) {
        expect((await send(p)).kind).toBe("failed");
      }
      expect(r.seen).toHaveLength(0);
    });
  });

  it("renders a certificate warning", async () => {
    const m = renderEmailNotice(certNotice(), MONITOR_URL);
    expect(m.subject).toBe("Certificate expires in 14 days · Shop");
    for (const part of [m.text, m.html]) {
      expect(part).toContain("5 January 2027 at 10:12 UTC");
      expect(part).toContain("Issued by: R11");
      expect(part).toContain("Open monitor");
      expect(part).toContain(MONITOR_URL);
      expect(part).not.toMatch(/\/ack\/|acknowledge|incident/i);
    }
    const evil = renderEmailNotice(certNotice({ name: "<img src=x>\r\nBcc: a@b.c", issuer: "<script>\"R11\"" }), MONITOR_URL);
    expect(evil.subject).toBe("Certificate expires in 14 days · <img src=x> Bcc: a@b.c");
    expect(evil.html).toContain("&lt;img src=x&gt;");
    expect(evil.html).toContain("&lt;script&gt;&quot;R11&quot;");
    expect(evil.html).not.toMatch(/<img|<script/);

    const r = await receiver((_q, res) => res.writeHead(200).end("{}"));
    open.push(r);
    const s = createSenders(config({ KA_RESEND_API_KEY: "k", KA_RESEND_API_URL: r.url }), counter());
    const rw = row("CERT_EXPIRY");
    expect((await s.EMAIL.send(rw, channel("EMAIL", { to: "a@example.com" }), signal())).kind).toBe("delivered");
    expect(JSON.parse(r.seen[0]!.body)).toMatchObject({ to: ["a@example.com"], ...m });
    expect(r.seen[0]!.headers["idempotency-key"]).toBe(rw.idempotencyKey);
  });
});
