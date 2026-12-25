import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { LiveHub } from "../../../src/live/hub.js";
import { sseWriter } from "../../../src/live/routes.js";
import type { Redis } from "../../../src/lib/redis.js";

const silent = { info() {}, warn() {}, error() {} };

class FakeSub extends EventEmitter {
  subscribe = vi.fn(async (..._c: string[]) => this.gate);
  unsubscribe = vi.fn(async (..._c: string[]) => 0);
  gate: Promise<void> = Promise.resolve();
}
const hubWith = (sub: FakeSub) => new LiveHub(sub as unknown as Redis, silent);
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("LiveHub", () => {
  it("subscribes once per channel and unsubscribes after the last listener", async () => {
    const sub = new FakeSub();
    const hub = hubWith(sub);
    const a = hub.add(["m1"], () => {});
    const b = hub.add(["m1"], () => {});
    await flush();
    expect(sub.subscribe).toHaveBeenCalledTimes(1);
    expect(sub.subscribe).toHaveBeenCalledWith("ka:live:m1");
    expect(hub.channelCount()).toBe(1);
    a();
    await flush();
    expect(sub.unsubscribe).not.toHaveBeenCalled();
    b();
    await flush();
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(hub.channelCount()).toBe(0);
  });

  it("unsubscribes a channel whose listener left before SUBSCRIBE resolved", async () => {
    const sub = new FakeSub();
    let open!: () => void;
    sub.gate = new Promise((r) => (open = r));
    const hub = hubWith(sub);
    const rm = hub.add(["m2"], () => {});
    await flush();
    expect(sub.subscribe).toHaveBeenCalledWith("ka:live:m2"); // in flight
    rm();
    await flush();
    expect(sub.unsubscribe).not.toHaveBeenCalled();
    open();
    await flush();
    await flush();
    expect(sub.unsubscribe).toHaveBeenCalledWith("ka:live:m2");
  });

  it("delivers messages only to that monitor's listeners", async () => {
    const sub = new FakeSub();
    const hub = hubWith(sub);
    const got1: string[] = [];
    const got2: string[] = [];
    hub.add(["m1"], (j) => got1.push(j));
    hub.add(["m2"], (j) => got2.push(j));
    sub.emit("message", "ka:live:m1", '{"a":1}');
    expect(got1).toEqual(['{"a":1}']);
    expect(got2).toEqual([]);
  });

  it("whenSubscribed waits for SUBSCRIBE", async () => {
    const sub = new FakeSub();
    const gates = new Map<string, () => void>();
    sub.subscribe.mockImplementation((c: string) => new Promise<void>((r) => gates.set(c, r)));
    const hub = hubWith(sub);
    hub.add(["m1", "m2"], () => {});
    let done = false;
    const p = hub.whenSubscribed(["m1", "m2"]).then(() => (done = true));
    await flush();
    expect(done).toBe(false);
    gates.get("ka:live:m1")!();
    await flush();
    expect(done).toBe(false);
    gates.get("ka:live:m2")!();
    await p;
    expect(done).toBe(true);
    expect(hub.channelCount()).toBe(2);
  });

  it("whenSubscribed rejects when SUBSCRIBE fails", async () => {
    const sub = new FakeSub();
    sub.subscribe.mockImplementation(async () => {
      throw new Error("boom");
    });
    const hub = hubWith(sub);
    hub.add(["m1"], () => {});
    await expect(hub.whenSubscribed(["m1"])).rejects.toThrow(/m1/);
    expect(hub.channelCount()).toBe(0);
  });

  it("closes every listener when the subscriber connection drops", async () => {
    const sub = new FakeSub();
    const hub = hubWith(sub);
    const closed = vi.fn();
    hub.add(["m1"], () => {}, closed);
    hub.add(["m2"], () => {}, closed);
    sub.emit("end");
    expect(closed).toHaveBeenCalledTimes(2);
    expect(hub.channelCount()).toBe(0);
  });
});

describe("sseWriter", () => {
  it("ends a response whose unsent data is over the limit", () => {
    const res = { writableLength: 300 * 1024, write: vi.fn(), end: vi.fn(), destroyed: false };
    const write = sseWriter(res as never, 256 * 1024);
    write("x");
    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalled();
  });
  it("writes while under the limit", () => {
    const res = { writableLength: 0, write: vi.fn(), end: vi.fn(), destroyed: false };
    sseWriter(res as never, 256 * 1024)("x");
    expect(res.write).toHaveBeenCalledWith("x");
  });
  it("does nothing once the response has ended but not yet closed", () => {
    const res = { writableLength: 0, write: vi.fn(), end: vi.fn(), destroyed: false, writableEnded: true };
    sseWriter(res as never, 256 * 1024)("x");
    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });
});
