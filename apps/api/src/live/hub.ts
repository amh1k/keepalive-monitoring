import type { Logger } from "../lib/log.js";
import type { Redis } from "../lib/redis.js";

const PREFIX = "ka:live:";

type Listener = { send: (json: string) => void; close?: () => void };
type Channel = { listeners: Set<Listener>; subscribed: boolean; syncing: Promise<void> };

/**
 * Fans Redis pub/sub messages on ka:live:<monitorId> out to SSE listeners.
 * One SUBSCRIBE per channel, whatever the number of listeners. When the subscriber
 * connection drops, every listener is closed so browsers reconnect and reload over REST.
 */
export class LiveHub {
  private readonly channels = new Map<string, Channel>();

  constructor(
    private readonly subscriber: Redis,
    private readonly log: Logger,
  ) {
    subscriber.on("message", (channel: string, message: string) => {
      for (const l of this.channels.get(channel)?.listeners ?? []) l.send(message);
    });
    subscriber.on("end", () => this.dropAll("end"));
    subscriber.on("error", (err: unknown) => this.dropAll("error", err));
  }

  /** Subscribes ka:live:<id> on the first listener and unsubscribes after the last; returns a remove function. */
  add(monitorIds: string[], send: (json: string) => void, close?: () => void): () => void {
    const listener: Listener = { send, close };
    const names = [...new Set(monitorIds)].map((id) => PREFIX + id);
    for (const name of names) {
      let ch = this.channels.get(name);
      if (!ch) {
        ch = { listeners: new Set(), subscribed: false, syncing: Promise.resolve() };
        this.channels.set(name, ch);
      }
      ch.listeners.add(listener);
      this.sync(name, ch);
    }
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      for (const name of names) {
        const ch = this.channels.get(name);
        if (!ch?.listeners.delete(listener)) continue;
        this.sync(name, ch);
      }
    };
  }

  /**
   * Resolves once every channel's SUBSCRIBE has completed (call it after add). Rejects when a
   * channel is not subscribed after its sync, for example because SUBSCRIBE failed.
   */
  async whenSubscribed(monitorIds: string[]): Promise<void> {
    const names = [...new Set(monitorIds)].map((id) => PREFIX + id);
    await Promise.all(
      names.map(async (name) => {
        const ch = this.channels.get(name);
        if (ch) await ch.syncing;
        if (!ch?.subscribed) throw new Error(`live channel ${name} is not subscribed`);
      }),
    );
  }

  /** Subscribed channels with at least one listener. */
  channelCount(): number {
    let n = 0;
    for (const ch of this.channels.values()) if (ch.listeners.size > 0 && ch.subscribed) n++;
    return n;
  }

  /** Serialises SUBSCRIBE/UNSUBSCRIBE per channel so the end state matches the listener set. */
  private sync(name: string, ch: Channel) {
    ch.syncing = ch.syncing.then(async () => {
      try {
        const want = ch.listeners.size > 0;
        if (want && !ch.subscribed) {
          await this.subscriber.subscribe(name);
          ch.subscribed = true;
        } else if (!want && ch.subscribed) {
          ch.subscribed = false;
          await this.subscriber.unsubscribe(name);
        }
      } catch (err) {
        this.log.warn("live pub/sub command failed", { channel: name, err: String(err) });
      }
      if (ch.listeners.size === 0 && !ch.subscribed && this.channels.get(name) === ch) {
        this.channels.delete(name);
      }
    });
  }

  private dropAll(reason: string, err?: unknown) {
    const all = new Set<Listener>();
    for (const ch of this.channels.values()) for (const l of ch.listeners) all.add(l);
    if (all.size === 0) return;
    this.log.warn("live subscriber connection lost, closing streams", { reason, streams: all.size, err: err && String(err) });
    for (const [name, ch] of this.channels) {
      ch.listeners.clear();
      this.sync(name, ch);
    }
    for (const l of all) l.close?.();
  }
}
