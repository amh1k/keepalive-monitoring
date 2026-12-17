import type { EventSourceLike } from "../src/live/stream";

/** A controllable EventSource. Every instance is kept in `FakeEventSource.all`. */
export class FakeEventSource implements EventSourceLike {
  static all: FakeEventSource[] = [];
  static reset() {
    FakeEventSource.all = [];
  }
  static get last(): FakeEventSource {
    const es = FakeEventSource.all.at(-1);
    if (!es) throw new Error("no EventSource was opened");
    return es;
  }

  readyState = 0;
  closed = false;
  onerror: ((e: Event) => void) | null = null;
  private listeners = new Map<string, ((e: MessageEvent<string>) => void)[]>();

  constructor(
    public url: string,
    public init?: EventSourceInit,
  ) {
    FakeEventSource.all.push(this);
  }

  addEventListener(type: string, fn: (e: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }

  emit(type: "ready" | "live", data: string | object = {}) {
    this.readyState = 1;
    const e = new MessageEvent(type, { data: typeof data === "string" ? data : JSON.stringify(data) });
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }

  /** An error; readyState 0 means the browser reconnects by itself, 2 that it gave up. */
  fail(readyState: 0 | 2) {
    this.readyState = readyState;
    this.onerror?.(new Event("error"));
  }
}
