import { describe, expect, it } from "vitest";
import { Notifier } from "../../../src/notifier/loop.js";
import type { OutboxStore } from "../../../src/notifier/store.js";
import type { ChannelRow, OutboxRow, Outcome, Sender } from "../../../src/notifier/types.js";

const silent = { info() {}, warn() {}, error() {} };

function row(i: number, channelId: string, attempts = 1): OutboxRow {
  return {
    id: `r${i}`, idempotencyKey: `test:${i}`, userId: "u", channelId, incidentId: null, eventType: "TEST",
    payload: { v: 1, event: "TEST", kind: "test", channelName: "c" }, traceparent: null, status: "SENDING",
    attempts, claimedBy: "me", createdAt: new Date(),
  };
}

function fakeStore(rows: OutboxRow[], finished: Array<[string, Outcome]>) {
  const ch = (id: string): ChannelRow => ({
    id, userId: "u", type: "WEBHOOK", name: "c", enabled: true, isDemoFeed: false, verifiedAt: null,
    configEnc: Buffer.alloc(0), encKeyId: 1, signingSecretEnc: null,
  });
  return {
    claim: async () => rows,
    alreadyDelivered: async () => false,
    recoveredDelivered: async () => false,
    channel: async (id: string) => ch(id),
    renew: async () => true,
    finish: async (r: OutboxRow, o: Outcome) => (finished.push([r.id, o]), "applied" as const),
    counts: async () => ({ PENDING: 0, SENDING: 0, FAILED: 0 }),
  } as unknown as OutboxStore;
}

describe("Notifier.runOnce", () => {
  it("sends different channels in parallel, at most 10, and one channel in order", async () => {
    const rows = [...Array.from({ length: 12 }, (_, i) => row(i, `c${i}`)), row(12, "c0"), row(13, "c0")];
    let inFlight = 0;
    let peak = 0;
    const order: string[] = [];
    const sender: Sender = {
      async send(r) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((res) => setTimeout(res, 20));
        if (r.channelId === "c0") order.push(r.id);
        inFlight--;
        return { kind: "delivered", latencyMs: 1 };
      },
    };
    const finished: Array<[string, Outcome]> = [];
    const n = new Notifier({
      store: fakeStore(rows, finished), senders: { DISCORD: sender, SLACK: sender, EMAIL: sender, WEBHOOK: sender },
      resolve: (c) => ({ ...c, config: { url: "https://x" } }), metrics: { finished() {} }, log: silent,
    });
    expect(await n.runOnce()).toBe(14);
    expect(peak).toBe(10);
    expect(order).toEqual(["r0", "r12", "r13"]);
    expect(finished).toHaveLength(14);
  });

  it("a sender that throws counts as a retry; a poison row fails without a send", async () => {
    const finished: Array<[string, Outcome]> = [];
    let calls = 0;
    const sender: Sender = { async send() { calls++; throw new Error("boom"); } };
    const n = new Notifier({
      store: fakeStore([row(1, "a"), row(2, "b", 9)], finished),
      senders: { DISCORD: sender, SLACK: sender, EMAIL: sender, WEBHOOK: sender },
      resolve: (c) => ({ ...c, config: {} }), metrics: { finished() {} }, log: silent,
    });
    await n.runOnce();
    expect(calls).toBe(1);
    expect(Object.fromEntries(finished)).toEqual({
      r1: { kind: "retry", error: "boom" },
      r2: { kind: "failed", error: "too many attempts" },
    });
  });
});

describe("account mail (no channel)", () => {
  it("goes to the EMAIL sender at the sealed address, never to a channel", async () => {
    const r: OutboxRow = {
      ...row(1, "x"), channelId: null,
      payload: { v: 1, event: "TEST", kind: "confirm_account", channelName: "account", link: "http://x/confirm-account/t" },
    };
    const finished: Array<[string, Outcome]> = [];
    const sent: string[] = [];
    const email: Sender = { async send(_r, ch) { sent.push(ch.config.to!); return { kind: "delivered", latencyMs: 1 }; } };
    const other: Sender = { async send() { throw new Error("wrong sender"); } };
    const store = fakeStore([r], finished);
    (store as unknown as { channel: () => never }).channel = () => { throw new Error("no channel lookup"); };
    const n = new Notifier({
      store, senders: { DISCORD: other, SLACK: other, EMAIL: email, WEBHOOK: other },
      resolve: () => { throw new Error("no resolve"); }, accountMail: () => ({ to: "me@example.io" }),
      metrics: { finished() {} }, log: silent,
    });
    await n.runOnce();
    expect(sent).toEqual(["me@example.io"]);
    expect(finished[0]![1]).toMatchObject({ kind: "delivered" });
  });

  it("mails about apps' changes wait when the user had one, and one user's never go out together", async () => {
    const mail = (i: number, userId: string): OutboxRow => ({
      ...row(i, "x"), userId, channelId: null, payload: { v: 1, event: "TEST", kind: "app_changes", channelName: "account" },
    });
    const finished: Array<[string, Outcome]> = [];
    const sentTo = new Set<string>();
    const store = fakeStore([mail(1, "a"), mail(2, "a"), mail(3, "b")], finished);
    (store as unknown as { appChangesWaitMs: (r: OutboxRow) => Promise<number> }).appChangesWaitMs = async (r) => (sentTo.has(r.userId) ? 3_600_000 : 0);
    const email: Sender = { async send(r) {
      await new Promise((ok) => setTimeout(ok, 20));
      sentTo.add(r.userId);
      return { kind: "delivered", latencyMs: 1 };
    } };
    const n = new Notifier({
      store, senders: { DISCORD: email, SLACK: email, EMAIL: email, WEBHOOK: email }, resolve: () => { throw new Error("no resolve"); },
      accountMail: () => ({ to: "me@example.io" }), metrics: { finished() {} }, log: silent,
    });
    await n.runOnce();
    expect(Object.fromEntries(finished)).toMatchObject({ r1: { kind: "delivered" }, r2: { kind: "deferred", delayMs: 3_600_000 }, r3: { kind: "delivered" } });
  });

  describe("a password reset", () => {
    const LINK = "http://x/reset-password/abc.def";
    async function run(send: Sender["send"]) {
      const r: OutboxRow = {
        ...row(3, "x"), channelId: null,
        payload: { v: 1, event: "TEST", kind: "reset_password", channelName: "account", toEnc: "sealed", linkEnc: "sealed", keyId: 1 },
      };
      const before = structuredClone(r);
      const finished: Array<[OutboxRow, Outcome]> = [];
      const logged: unknown[] = [];
      const line = (...args: unknown[]) => void logged.push(args);
      const other: Sender = { async send() { throw new Error("wrong sender"); } };
      const store = {
        ...fakeStore([r], []),
        finish: async (rw: OutboxRow, o: Outcome) => (finished.push([rw, o]), "applied" as const),
      } as unknown as OutboxStore;
      const n = new Notifier({
        store, senders: { DISCORD: other, SLACK: other, EMAIL: { send }, WEBHOOK: other },
        resolve: () => { throw new Error("no resolve"); }, accountMail: () => ({ to: "me@example.io", link: LINK }),
        metrics: { finished() {} }, log: { info: line, warn: line, error: line },
      });
      await n.runOnce();
      expect(r).toEqual(before);
      expect(finished).toHaveLength(1);
      expect(finished[0]![0]).toBe(r);
      expect(JSON.stringify([finished, logged])).not.toContain("abc.def");
      return { outcome: finished[0]![1], logged };
    }

    it("a reset row is sent to the opened address with its link", async () => {
      const sent: unknown[] = [];
      const { outcome } = await run(async (r, ch) => {
        sent.push([ch.config.to, (r.payload as { link?: string }).link]);
        return { kind: "delivered", latencyMs: 1 };
      });
      expect(sent).toEqual([["me@example.io", LINK]]);
      expect(outcome.kind).toBe("delivered");
    });

    it("an error that quotes the link is replaced; any other is kept", async () => {
      const thrown = await run(async () => { throw new Error(`bad body: ${LINK}`); });
      expect(thrown.outcome).toEqual({ kind: "retry", error: "email send failed" });
      expect(thrown.logged).toHaveLength(1);
      const returned = await run(async () => ({ kind: "failed", httpStatus: 422, error: "HTTP 422: /abc.def" }));
      expect(returned.outcome).toEqual({ kind: "failed", httpStatus: 422, error: "email send failed" });
      const plain = await run(async () => ({ kind: "failed", error: "EMAIL_RESET_DAILY_CAP" }));
      expect(plain.outcome).toEqual({ kind: "failed", error: "EMAIL_RESET_DAILY_CAP" });
    });
  });

  it("fails without a send when the address can't be opened", async () => {
    const r: OutboxRow = { ...row(2, "x"), channelId: null };
    const finished: Array<[string, Outcome]> = [];
    const s: Sender = { async send() { throw new Error("sent"); } };
    const n = new Notifier({
      store: fakeStore([r], finished), senders: { DISCORD: s, SLACK: s, EMAIL: s, WEBHOOK: s },
      resolve: () => { throw new Error("no resolve"); }, accountMail: () => null, metrics: { finished() {} }, log: silent,
    });
    await n.runOnce();
    expect(finished[0]![1]).toEqual({ kind: "failed", error: "invalid account mail" });
  });
});

describe("Notifier.run (final review C1, I1)", () => {
  const senders = (s: Sender) => ({ DISCORD: s, SLACK: s, EMAIL: s, WEBHOOK: s });
  const resolve = (c: ChannelRow) => ({ ...c, config: { url: "https://x" } });

  it("idle passes don't pile up abort listeners", async () => {
    let claims = 0;
    const store = { ...fakeStore([], []), claim: async () => (claims++, []) } as unknown as OutboxStore;
    const n = new Notifier({ store, senders: senders({ send: async () => ({ kind: "delivered", latencyMs: 1 }) }), resolve, metrics: { finished() {} }, log: silent });
    const ctl = new AbortController();
    const running = n.run(ctl.signal, { pollMs: 0 });
    while (claims < 300) await new Promise((r) => setTimeout(r, 1));
    const { getEventListeners } = await import("node:events");
    expect(getEventListeners(ctl.signal, "abort").length).toBeLessThanOrEqual(2);
    ctl.abort();
    await running;
  });

  it("a row whose lease can't be renewed is not sent", async () => {
    const sent: string[] = [];
    const finished: Array<[string, Outcome]> = [];
    const store = { ...fakeStore([row(1, "a"), row(2, "b")], finished), renew: async (r: OutboxRow) => r.id !== "r2" } as unknown as OutboxStore;
    const n = new Notifier({
      store, senders: senders({ send: async (r) => (sent.push(r.id), { kind: "delivered", latencyMs: 1 }) }), resolve,
      metrics: { finished() {} }, log: silent,
    });
    await n.runOnce();
    expect(sent).toEqual(["r1"]);
    expect(finished.map(([id]) => id)).toEqual(["r1"]);
  });
});
