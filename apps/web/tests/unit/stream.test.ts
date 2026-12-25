import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_URL } from "../../src/api/client";
import { BACKOFF_MS, openLive } from "../../src/live/stream";
import { FakeEventSource } from "../fakeEventSource";

const open = (url: string) => new FakeEventSource(url);

type Refresh = () => Promise<"ok" | "signed-out">;

function setup(refresh = vi.fn<Refresh>(async () => "ok")) {
  const onReady = vi.fn();
  const onUpdate = vi.fn();
  const onSignedOut = vi.fn();
  const close = openLive({ monitorIds: ["a", "b"], onReady, onUpdate, onSignedOut, refresh, open });
  return { onReady, onUpdate, onSignedOut, refresh, close };
}

/** Lets the awaited refresh settle. */
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("openLive", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("opens the live URL with the monitor ids", () => {
    setup();
    expect(FakeEventSource.last.url).toBe(`${API_URL}/api/v2/live?monitors=a,b`);
  });

  it("openLive calls onReady on every ready", () => {
    const { onReady, refresh } = setup();
    const es = FakeEventSource.last;
    es.emit("ready");
    expect(onReady).toHaveBeenCalledTimes(1);
    es.fail(0); // the browser reconnects by itself
    es.emit("ready");
    expect(onReady).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("openLive parses live events and ignores unknown fields", () => {
    const { onUpdate } = setup();
    FakeEventSource.last.emit("live", {
      monitorId: "a",
      verdict: "VERDICT_DOWN",
      verdictSinceMs: "1765454400000",
      regions: { fra: { ok: false } },
      results: [],
      somethingNew: { x: 1 },
    });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const u = onUpdate.mock.calls[0]![0];
    expect(u.monitorId).toBe("a");
    expect(u.verdictSinceMs).toBe(1765454400000n);
    expect(typeof u.verdictSinceMs).toBe("bigint");
    expect(u.regions.fra.ok).toBe(false);
  });

  it("ignores malformed live data", () => {
    const { onUpdate } = setup();
    FakeEventSource.last.emit("live", "{not json");
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("openLive refreshes the session after the stream closes and reopens", async () => {
    const { refresh } = setup();
    const first = FakeEventSource.last;
    first.fail(2);
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(first.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeEventSource.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeEventSource.all).toHaveLength(2);
    expect(FakeEventSource.last.url).toBe(first.url);
  });

  it("openLive signs out when refresh says signed-out", async () => {
    const { onSignedOut } = setup(vi.fn<Refresh>(async () => "signed-out"));
    FakeEventSource.last.fail(2);
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("reopens after a refresh that fails on the network", async () => {
    setup(vi.fn<Refresh>(async () => Promise.reject(new Error("offline"))));
    FakeEventSource.last.fail(2);
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeEventSource.all).toHaveLength(2);
  });

  it("openLive backs off and resets after ready", async () => {
    setup();
    const delays: number[] = [];
    const expected = [...BACKOFF_MS, 30_000];
    expect(expected).toEqual([1000, 2000, 5000, 10000, 30000, 30000]);
    for (const d of expected) {
      const n = FakeEventSource.all.length;
      FakeEventSource.last.fail(2);
      await flush();
      await vi.advanceTimersByTimeAsync(d - 1);
      expect(FakeEventSource.all).toHaveLength(n);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeEventSource.all).toHaveLength(n + 1);
      delays.push(d);
    }
    expect(delays).toEqual(expected);

    FakeEventSource.last.emit("ready");
    const n = FakeEventSource.all.length;
    FakeEventSource.last.fail(2);
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeEventSource.all).toHaveLength(n + 1);
  });

  it("close stops everything", async () => {
    const { close, refresh, onReady } = setup();
    const es = FakeEventSource.last;
    close();
    expect(es.closed).toBe(true);
    es.fail(2);
    es.emit("ready");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(refresh).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("close during a pending refresh opens nothing", async () => {
    let resolve!: (v: "ok") => void;
    const { close } = setup(vi.fn<Refresh>(() => new Promise<"ok">((r) => (resolve = r))));
    FakeEventSource.last.fail(2);
    close();
    resolve("ok");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.all).toHaveLength(1);
  });
});
