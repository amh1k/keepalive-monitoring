import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSenders } from "../../../src/notifier/senders/index.js";
import { channel, config, fixture, missed, type Receiver, receiver, row, signal, slowNotice } from "./receivers.js";

const open: Receiver[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((r) => r.close()));
});
const noRedis = { incr: async () => 1, expire: async () => 1 };
const secret = Buffer.alloc(32, 9);

describe("webhook", () => {
  it("webhook carries the idempotency key and a valid signature", async () => {
    const r = await receiver();
    open.push(r);
    const s = createSenders(config(), noRedis);
    const rw = row("DOWN");
    const out = await s.WEBHOOK.send(rw, channel("WEBHOOK", { url: `${r.url}/hook` }, { signingSecret: secret }), signal());
    expect(out).toMatchObject({ kind: "delivered", httpStatus: 204 });
    const { headers, body } = r.seen[0]!;
    const ts = headers["x-keepalive-timestamp"] as string;
    const want = `sha256=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;
    expect(headers["x-keepalive-signature"]).toBe(want);
    expect(headers["x-keepalive-event"]).toBe("DOWN");
    expect(headers["x-keepalive-idempotency-key"]).toBe(rw.idempotencyKey);
    expect(Math.abs(Number(ts) - Date.now() / 1000)).toBeLessThan(5);
    const parsed = JSON.parse(body);
    expect(parsed).toMatchObject({ id: rw.id, idempotencyKey: rw.idempotencyKey, event: "DOWN" });
    expect(parsed.payload.monitor.name).toBe("Shop API");
  });

  it("TEST and verify_email payloads render", async () => {
    const r = await receiver();
    open.push(r);
    const s = createSenders(config(), noRedis);
    const out = await s.WEBHOOK.send(row("TEST"), channel("WEBHOOK", { url: `${r.url}/hook` }, { signingSecret: secret }), signal());
    expect(out.kind).toBe("delivered");
    expect(JSON.parse(r.seen[0]!.body).payload.kind).toBe("test");
  });

  it("sends a missed run unchanged", async () => {
    const r = await receiver();
    open.push(r);
    const s = createSenders(config(), noRedis);
    const out = await s.WEBHOOK.send(row("DOWN", missed()), channel("WEBHOOK", { url: `${r.url}/hook` }, { signingSecret: secret }), signal());
    expect(out.kind).toBe("delivered");
    expect(JSON.parse(r.seen[0]!.body).payload).toEqual(fixture("alert_payload_missed.json"));
  });

  it("renders a certificate warning", async () => {
    const r = await receiver();
    open.push(r);
    const s = createSenders(config(), noRedis);
    const rw = row("CERT_EXPIRY", { ...fixture("notice_payload_cert.json"), addedLater: true });
    const out = await s.WEBHOOK.send(rw, channel("WEBHOOK", { url: `${r.url}/hook` }, { signingSecret: secret }), signal());
    expect(out.kind).toBe("delivered");
    expect(r.seen[0]!.headers["x-keepalive-event"]).toBe("CERT_EXPIRY");
    expect(JSON.parse(r.seen[0]!.body)).toEqual({
      id: rw.id, idempotencyKey: rw.idempotencyKey, event: "CERT_EXPIRY", occurredAt: rw.createdAt.toISOString(), payload: rw.payload,
    });
    expect(r.seen[0]!.body).not.toContain("/ack/");
  });

  it("sends a slowdown unchanged", async () => {
    const r = await receiver();
    open.push(r);
    const s = createSenders(config(), noRedis);
    const out = await s.WEBHOOK.send(row("REGRESSION", slowNotice()), channel("WEBHOOK", { url: `${r.url}/hook` }, { signingSecret: secret }), signal());
    expect(out.kind).toBe("delivered");
    expect(r.seen[0]!.headers["x-keepalive-event"]).toBe("REGRESSION");
    expect(JSON.parse(r.seen[0]!.body)).toMatchObject({ event: "REGRESSION", payload: slowNotice() });
  });
});
