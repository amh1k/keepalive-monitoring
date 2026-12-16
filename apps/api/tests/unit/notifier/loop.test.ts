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
    finish: async (r: OutboxRow, o: Outcome) => (finished.push([r.id, o]), "applied" as const),
    counts: async () => ({ PENDING: 0, SENDING: 0, FAILED: 0 }),
  } as unknown as OutboxStore;
}

describe("Notifier.runOnce", () => {
  it("sends different channels in parallel, at most 5, and one channel in order", async () => {
    const rows = [...Array.from({ length: 8 }, (_, i) => row(i, `c${i}`)), row(8, "c0"), row(9, "c0")];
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
    expect(await n.runOnce()).toBe(10);
    expect(peak).toBe(5);
    expect(order).toEqual(["r0", "r8", "r9"]);
    expect(finished).toHaveLength(10);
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
