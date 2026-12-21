import { verifySendsKey } from "../../src/lib/rediskeys.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { AAD_CHANNEL_CONFIG, AAD_CHANNEL_SECRET, AAD_MONITOR_HEADERS, decrypt, encrypt } from "../../src/lib/secrets.js";
import { signLink } from "../../src/lib/links.js";
import {
  closeOwnerDb, makeApp, ORIGIN, ownerDb, type Session, signInGuest, signUp, TEST_LINK_SECRET, type TestApp,
} from "./helpers.js";
import { describeDb } from "./setup.js";

// No real DNS in tests: one name resolves to loopback, everything else to a public address.
vi.mock("node:dns/promises", async (orig) => {
  const real = await orig<typeof import("node:dns/promises")>();
  const lookup = async (host: string) =>
    host === "evil.test" ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "93.184.215.14", family: 4 }];
  return { ...real, default: { ...real, lookup }, lookup };
});

const DISCORD = "https://discord.com/api/webhooks/123456789012/abcDEF-token_xyz";
const SLACK = "https://hooks.slack.com/services/T0123ABC/B0456DEF/s3cr3tTokenValue";
const HOOK = "https://hooks.example.com/keepalive/s3cret-path";
const EMAIL = "alice.secret@example.com";

describeDb("channels", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await makeApp();
  });
  afterAll(async () => {
    await t?.close();
    await closeOwnerDb();
  });

  const create = (s: Session, body: object) => s.c.post("/api/v2/channels").set("Cookie", s.cookie).send(body);
  const row = async (id: string) => (await ownerDb().query("SELECT * FROM notification_channels WHERE id = $1", [id])).rows[0];
  const testRows = async (channelId: string) =>
    (await ownerDb().query("SELECT * FROM outbox WHERE channel_id = $1 ORDER BY created_at", [channelId])).rows;

  it("create a channel of each type", async () => {
    const s = await signUp(t.app, "ch");
    const inputs = [
      { type: "DISCORD", name: "Discord", config: { url: DISCORD } },
      { type: "SLACK", name: "Slack", config: { url: SLACK } },
      { type: "WEBHOOK", name: "Hook", config: { url: HOOK } },
      { type: "EMAIL", name: "Mail", config: { to: EMAIL } },
    ];
    const bodies: string[] = [];
    for (const input of inputs) {
      const res = await create(s, input);
      expect(res.status).toBe(201);
      bodies.push(JSON.stringify(res.body));
      const ch = res.body.channel;
      expect(ch).toMatchObject({ type: input.type, name: input.name, enabled: true, isDemoFeed: false });
      const r = await row(ch.id);
      const plain = decrypt(t.deps.config.encKeys, r.enc_key_id, r.config_enc, AAD_CHANNEL_CONFIG);
      expect(JSON.parse(plain.toString())).toEqual(input.config);
      expect(() => decrypt(t.deps.config.encKeys, r.enc_key_id, r.config_enc, AAD_MONITOR_HEADERS)).toThrow();
      if (input.type === "WEBHOOK") {
        expect(res.body.signingSecret).toHaveLength(43);
        const secret = decrypt(t.deps.config.encKeys, r.enc_key_id, r.signing_secret_enc, AAD_CHANNEL_SECRET);
        expect(secret.toString("utf8")).toBe(res.body.signingSecret);
        expect(ch.target).toBe("https://hooks.example.com/…");
      } else {
        expect(res.body.signingSecret).toBeUndefined();
        expect(r.signing_secret_enc).toBeNull();
      }
    }
    const list = await s.c.get("/api/v2/channels").set("Cookie", s.cookie);
    expect(list.status).toBe(200);
    expect(list.body.channels).toHaveLength(4);
    bodies.push(JSON.stringify(list.body));
    for (const b of bodies) {
      for (const secret of [DISCORD, SLACK, HOOK, EMAIL, "abcDEF-token_xyz", "s3cr3tTokenValue", "s3cret-path"]) {
        expect(b).not.toContain(secret);
      }
    }
  });

  it("Discord and Slack only on their official hosts", async () => {
    const s = await signUp(t.app, "ch");
    let res = await create(s, { type: "DISCORD", name: "D", config: { url: "https://evil.example/api/webhooks/1/a" } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("UNOFFICIAL_HOST");
    res = await create(s, { type: "DISCORD", name: "D", config: { url: SLACK } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("UNOFFICIAL_HOST");
    res = await create(s, { type: "SLACK", name: "S", config: { url: DISCORD } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("UNOFFICIAL_HOST");
  });

  it("webhook URLs are checked on save", async () => {
    const s = await signUp(t.app, "ch");
    const hook = (url: string) => create(s, { type: "WEBHOOK", name: "H", config: { url } });
    let res = await hook("http://hooks.example.com");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    for (const url of ["https://127.0.0.1/", "https://10.0.0.1/", "https://evil.test/", "https://localhost./"]) {
      res = await hook(url);
      expect(res.status, url).toBe(400);
      expect(res.body.error.code, url).toBe("UNSAFE_TARGET");
    }
    res = await hook("https://user:pw@hooks.example.com/");
    expect(res.status).toBe(400);
    const { rows } = await ownerDb().query("SELECT count(*)::int AS n FROM notification_channels WHERE user_id = $1", [s.id]);
    expect(rows[0].n).toBe(0);
  });

  it("guests cannot create channels or policies", async () => {
    const g = await signInGuest(t.app);
    const res = await create(g, { type: "WEBHOOK", name: "H", config: { url: HOOK } });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("GUEST_NOT_ALLOWED");
    const { rows: [m] } = await ownerDb().query(
      `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'mine', 'https://example.com') RETURNING id`, [g.id]);
    const put = await g.c.put(`/api/v2/monitors/${m.id}/policies`).set("Cookie", g.cookie).send({ policies: [] });
    expect(put.status).toBe(403);
    expect(put.body.error.code).toBe("GUEST_NOT_ALLOWED");
    // The demo feed (Task 9 creates it at sign-in when the demo is on) is listed read-only.
    const enc = encrypt(t.deps.config.encKeys, Buffer.from('{"demo":true}'), AAD_CHANNEL_CONFIG);
    const { rows: [feed] } = await ownerDb().query(
      `INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id, is_demo_feed, verified_at)
       VALUES ($1, 'DISCORD', 'Demo feed', $2, $3, true, now()) RETURNING id`, [g.id, enc.data, enc.keyId]);
    const list = await g.c.get("/api/v2/channels").set("Cookie", g.cookie);
    expect(list.status).toBe(200);
    expect(list.body.channels).toContainEqual(expect.objectContaining({ id: feed.id, isDemoFeed: true }));
    const patch = await g.c.patch(`/api/v2/channels/${feed.id}`).set("Cookie", g.cookie).send({ name: "x" });
    expect(patch.status).toBe(403);
    expect(patch.body.error.code).toBe("DEMO_CHANNEL_READONLY");
  });

  it("the channel limit is 10", async () => {
    const s = await signUp(t.app, "ch");
    for (let i = 0; i < 10; i++) {
      expect((await create(s, { type: "DISCORD", name: `D${i}`, config: { url: DISCORD } })).status).toBe(201);
    }
    const res = await create(s, { type: "DISCORD", name: "D10", config: { url: DISCORD } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("CHANNEL_LIMIT");
  });

  it("another user's channel is a 404", async () => {
    const a = await signUp(t.app, "ch");
    const b = await signUp(t.app, "ch");
    const ch = (await create(a, { type: "WEBHOOK", name: "A's", config: { url: HOOK } })).body.channel;
    const before = await row(ch.id);
    const { rows: [m] } = await ownerDb().query(
      `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'b', 'https://example.com') RETURNING id`, [b.id]);
    const calls = [
      b.c.patch(`/api/v2/channels/${ch.id}`).set("Cookie", b.cookie).send({ name: "mine now" }),
      b.c.delete(`/api/v2/channels/${ch.id}`).set("Cookie", b.cookie),
      b.c.post(`/api/v2/channels/${ch.id}/test`).set("Cookie", b.cookie),
      b.c.get(`/api/v2/channels/${ch.id}/deliveries`).set("Cookie", b.cookie),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(404);
    const pol = await b.c.put(`/api/v2/monitors/${m.id}/policies`).set("Cookie", b.cookie)
      .send({ policies: [{ channelId: ch.id, events: ["DOWN"] }] });
    expect(pol.status).toBe(400);
    expect(pol.body.error.details[0].path).toEqual(["policies", 0, "channelId"]);
    expect(await row(ch.id)).toEqual(before);
    expect(await testRows(ch.id)).toHaveLength(0);
  });

  it("email channels need verification", async () => {
    const s = await signUp(t.app, "ch");
    const res = await create(s, { type: "EMAIL", name: "Mail", config: { to: EMAIL } });
    expect(res.status).toBe(201);
    const ch = res.body.channel;
    expect(ch.verified).toBe(false);
    const rows = await testRows(ch.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: "TEST", status: "PENDING" });
    expect(rows[0].idempotency_key).toMatch(/^test:[0-9a-f-]{36}$/);
    expect(rows[0].payload).toMatchObject({ v: 1, event: "TEST", kind: "verify_email", channelName: "Mail" });
    const link: string = rows[0].payload.link;
    expect(link.startsWith(`${ORIGIN}/verify-email/`)).toBe(true);
    const token = link.slice(`${ORIGIN}/verify-email/`.length);

    const test = await s.c.post(`/api/v2/channels/${ch.id}/test`).set("Cookie", s.cookie);
    expect(test.status).toBe(409);
    expect(test.body.error.code).toBe("EMAIL_NOT_VERIFIED");

    const verify = (tok: string) => s.c.post("/api/v2/channels/verify").send({ token: tok });
    const tampered = await verify(`${token.slice(0, -2)}${token.endsWith("AA") ? "BB" : "AA"}`);
    expect(tampered.status).toBe(400);
    expect(tampered.body.error.code).toBe("LINK_INVALID");
    const ack = await verify(signLink(TEST_LINK_SECRET, "ack", ch.id, 3600));
    expect(ack.status).toBe(400);
    expect(ack.body.error.code).toBe("LINK_INVALID");
    const expired = await verify(signLink(TEST_LINK_SECRET, "verify-email", ch.id, 10, new Date(Date.now() - 3600_000)));
    expect(expired.status).toBe(410);
    expect(expired.body.error.code).toBe("LINK_EXPIRED");

    // No session needed.
    const ok = await verify(token);
    expect(ok.status).toBe(200);
    expect(ok.body.channel).toMatchObject({ id: ch.id, verified: true });
    expect((await row(ch.id)).verified_at).not.toBeNull();
    expect((await s.c.post(`/api/v2/channels/${ch.id}/test`).set("Cookie", s.cookie)).status).toBe(202);

    // A new address clears the verification and queues another; the old link no longer verifies it.
    const patch = await s.c.patch(`/api/v2/channels/${ch.id}`).set("Cookie", s.cookie).send({ config: { to: "bob@example.com" } });
    expect(patch.status).toBe(200);
    expect(patch.body.channel.verified).toBe(false);
    expect((await testRows(ch.id)).filter((r) => r.payload.kind === "verify_email")).toHaveLength(2);
    const stale = await verify(token);
    expect(stale.status).toBe(400);
    expect((await row(ch.id)).verified_at).toBeNull();
  });

  it("updating a webhook URL re-checks it", async () => {
    const s = await signUp(t.app, "ch");
    const ch = (await create(s, { type: "WEBHOOK", name: "H", config: { url: HOOK } })).body.channel;
    const before = await row(ch.id);
    const res = await s.c.patch(`/api/v2/channels/${ch.id}`).set("Cookie", s.cookie).send({ config: { url: "https://10.1.2.3/hook" } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("UNSAFE_TARGET");
    expect(await row(ch.id)).toEqual(before);
    const ok = await s.c.patch(`/api/v2/channels/${ch.id}`).set("Cookie", s.cookie).send({ enabled: false, name: "Renamed" });
    expect(ok.status).toBe(200);
    expect(ok.body.channel).toMatchObject({ enabled: false, name: "Renamed" });
    expect((await s.c.delete(`/api/v2/channels/${ch.id}`).set("Cookie", s.cookie)).status).toBe(204);
    expect(await row(ch.id)).toBeUndefined();
  });

  it("an account can trigger 3 confirmation emails a day", async () => {
    const s = await signUp(t.app, "verify-cap");
    // The account's own confirmation mail took one of the day's sends; start this test from zero.
    const dayKey = verifySendsKey(s.id, new Date());
    expect(await t.deps.redis.get(dayKey)).toBe("1");
    await t.deps.redis.del(dayKey);
    const res = await create(s, { type: "EMAIL", name: "Mail", config: { to: "a1@example.com" } });
    expect(res.status).toBe(201);
    const id = res.body.channel.id;
    const patch = (to: string) => s.c.patch(`/api/v2/channels/${id}`).set("Cookie", s.cookie).send({ config: { to } });
    expect((await patch("a2@example.com")).status).toBe(200);
    expect((await patch("a3@example.com")).status).toBe(200);
    const fourth = await patch("a4@example.com");
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe("VERIFY_LIMIT");
    expect(await testRows(id)).toHaveLength(3);
    // The refused change didn't happen.
    const again = await s.c.get("/api/v2/channels").set("Cookie", s.cookie);
    expect(again.body.channels.find((c: { id: string }) => c.id === id).target).not.toContain("a4");
    // A new email channel counts too.
    const other = await create(s, { type: "EMAIL", name: "Mail 2", config: { to: "b@example.com" } });
    expect(other.status).toBe(429);
    // Other channel types are unaffected.
    expect((await create(s, { type: "WEBHOOK", name: "Hook", config: { url: HOOK } })).status).toBe(201);
  });
});
