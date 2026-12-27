// The notifier's claim-and-send loop (spec 6.8, D52).
import { ALREADY_DELIVERED } from "../alerts/status.js";
import type { Logger } from "../lib/log.js";
import type { Redis } from "../lib/redis.js";
import { OUTBOX_EVENTS } from "../lib/rediskeys.js";
import { CLAIM_LIMIT, MAX_ATTEMPTS, MAX_IN_FLIGHT, SEND_TIMEOUT_MS } from "./backoff.js";
import type { NotifierMetrics } from "./metrics.js";
import type { OutboxStore } from "./store.js";
import type { ChannelRow, OutboxRow, Outcome, ResolvedChannel, SenderRegistry } from "./types.js";

const SHUTDOWN_GRACE_MS = 15_000;

export type NotifierDeps = {
  store: OutboxStore;
  senders: SenderRegistry;
  resolve(ch: ChannelRow): ResolvedChannel;
  metrics: NotifierMetrics;
  log: Logger;
  /** Opens the sealed address, and a reset's sealed link, of account mail (a row without a channel). */
  accountMail?(row: OutboxRow): { to: string; link?: string } | null;
};

const isAppChanges = (row: OutboxRow) =>
  row.channelId === null && (row.payload as { kind?: unknown } | null)?.kind === "app_changes";

const isVerifyEmail = (row: OutboxRow) =>
  row.eventType === "TEST" && (row.payload as { kind?: unknown } | null)?.kind === "verify_email";

/** Keeps an opened link out of last_error, the delivery record and the log, whatever the error text quotes. */
function withoutLink(outcome: Outcome, link: string | undefined): Outcome {
  if (!link || !("error" in outcome)) return outcome;
  // The start of the token is enough: errors are cut to a maximum length.
  const token = link.slice(link.lastIndexOf("/") + 1).slice(0, 16);
  return token && !outcome.error.includes(token) ? outcome : { ...outcome, error: "email send failed" };
}

/** Runs fn over items with at most `limit` in flight. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export class Notifier {
  constructor(private readonly deps: NotifierDeps) {}

  /** Claims once and processes the batch. Returns the number of rows processed. */
  async runOnce(): Promise<number> {
    const rows = await this.deps.store.claim(CLAIM_LIMIT);
    // One channel's rows go out one after another in claim order (a DOWN before its RECOVERED);
    // different channels in parallel. The mails about apps' changes too, one user's after another.
    const byChannel = new Map<string, OutboxRow[]>();
    for (const r of rows) {
      const key = r.channelId ?? (isAppChanges(r) ? `app:${r.userId}` : `row:${r.id}`);
      const list = byChannel.get(key);
      if (list) list.push(r);
      else byChannel.set(key, [r]);
    }
    await pool([...byChannel.values()], MAX_IN_FLIGHT, async (list) => {
      for (const row of list) await this.process(row);
    });
    return rows.length;
  }

  /** `outcome: null` means the claim was lost before sending: nothing is sent or written. */
  private async decide(row: OutboxRow): Promise<{ outcome: Outcome | null; type: string; attempted: boolean }> {
    const { store, senders, resolve } = this.deps;
    if (row.attempts > MAX_ATTEMPTS) {
      return { outcome: { kind: "failed", error: "too many attempts" }, type: "UNKNOWN", attempted: false };
    }
    if (await store.alreadyDelivered(row.idempotencyKey)) {
      return { outcome: { kind: "skipped", reason: ALREADY_DELIVERED }, type: "UNKNOWN", attempted: false };
    }
    if (row.channelId == null) return this.decideAccountMail(row);
    const ch = await store.channel(row.channelId);
    if (!ch) return { outcome: { kind: "skipped", reason: "channel deleted" }, type: "UNKNOWN", attempted: false };
    const type = ch.type;
    const skip = (reason: string) => ({ outcome: { kind: "skipped", reason } as Outcome, type, attempted: false });
    if (!ch.enabled) return skip("channel disabled");
    if (type === "EMAIL" && !ch.verifiedAt && !isVerifyEmail(row)) return skip("email not verified");
    if (row.eventType === "DOWN" && row.incidentId && (await store.recoveredDelivered(row.incidentId, row.channelId))) {
      return skip("already recovered");
    }
    let resolved: ResolvedChannel;
    try {
      resolved = resolve(ch);
    } catch {
      return { outcome: { kind: "failed", error: "invalid channel config" }, type, attempted: true };
    }
    const sender = senders[type];
    if (!sender) return { outcome: { kind: "failed", error: `unsupported channel type ${type}` }, type, attempted: true };
    // Restart the lease from now, still only if this claim holds: a row that waited behind its channel's
    // earlier rows must not be claimed and sent again by another notifier (final review I1).
    if (!(await store.renew(row))) return { outcome: null, type, attempted: false };
    let outcome: Outcome;
    try {
      outcome = await sender.send(row, resolved, AbortSignal.timeout(SEND_TIMEOUT_MS));
    } catch (e) {
      outcome = { kind: "retry", error: e instanceof Error ? e.message || e.name : String(e) };
    }
    return { outcome, type, attempted: true };
  }

  /** Account mail: the EMAIL sender at the sealed address. */
  private async decideAccountMail(row: OutboxRow): Promise<{ outcome: Outcome | null; type: string; attempted: boolean }> {
    const mail = this.deps.accountMail?.(row) ?? null;
    if (!mail) return { outcome: { kind: "failed", error: "invalid account mail" }, type: "EMAIL", attempted: false };
    if (isAppChanges(row)) {
      const delayMs = await this.deps.store.appChangesWaitMs(row);
      if (delayMs > 0) return { outcome: { kind: "deferred", delayMs }, type: "EMAIL", attempted: false };
    }
    if (!(await this.deps.store.renew(row))) return { outcome: null, type: "EMAIL", attempted: false };
    const channel: ResolvedChannel = {
      id: "account", userId: row.userId, type: "EMAIL", name: "account", enabled: true, isDemoFeed: false,
      verifiedAt: null, encKeyId: 0, config: { to: mail.to },
    };
    // Only the sender sees the opened link: everything else keeps the original row.
    const toSend = mail.link ? { ...row, payload: { ...(row.payload as object), link: mail.link } } : row;
    let outcome: Outcome;
    try {
      outcome = await this.deps.senders.EMAIL.send(toSend, channel, AbortSignal.timeout(SEND_TIMEOUT_MS));
    } catch (e) {
      outcome = { kind: "retry", error: e instanceof Error ? e.message || e.name : String(e) };
    }
    return { outcome: withoutLink(outcome, mail.link), type: "EMAIL", attempted: true };
  }

  private async process(row: OutboxRow): Promise<void> {
    const { store, metrics, log } = this.deps;
    try {
      const { outcome, type, attempted } = await this.decide(row);
      if (!outcome) {
        log.warn("outbox row was claimed again before it was sent", { outbox_id: row.id });
        return;
      }
      const res = await store.finish(row, outcome, type, { attempted });
      if (res === "stale") {
        log.warn("outbox row was claimed again before this attempt finished", { outbox_id: row.id, outcome: outcome.kind });
        return;
      }
      const final = outcome.kind === "failed" || (outcome.kind === "retry" && row.attempts >= MAX_ATTEMPTS);
      if (outcome.kind === "delivered" || final) {
        metrics.finished(type, outcome.kind === "delivered" ? "delivered" : "failed", Date.now() - row.createdAt.getTime());
      }
      if (outcome.kind !== "delivered" && outcome.kind !== "skipped") {
        log.info("outbox row not delivered", {
          outbox_id: row.id, attempts: row.attempts, outcome: outcome.kind,
          ...("error" in outcome ? { err: outcome.error } : {}),
        });
      }
    } catch (e) {
      // The lease runs out and another claim retries the row.
      log.error("outbox row processing failed", { outbox_id: row.id, err: String(e) });
    }
  }

  /**
   * Claims every pollMs (default 1 s) and at once on a nudge (nudges during a batch coalesce into one
   * more pass). On abort it claims nothing more and waits at most 15 s for the batch in flight.
   */
  async run(signal: AbortSignal, opts: { pollMs?: number; nudges?: AsyncIterable<void> } = {}): Promise<void> {
    const pollMs = opts.pollMs ?? 1_000;
    let poked = false;
    let wake: (() => void) | null = null;
    const poke = () => {
      poked = true;
      wake?.();
    };
    signal.addEventListener("abort", poke, { once: true });
    if (opts.nudges) {
      const it = opts.nudges;
      void (async () => {
        try {
          for await (const _ of it) {
            if (signal.aborted) break;
            poke();
          }
        } catch (e) {
          this.deps.log.warn("nudge stream ended", { err: String(e) });
        }
      })();
    }

    // One promise for the whole run: a listener added per pass would pile up (final review C1).
    const graceAfterAbort = new Promise<void>((resolve) => {
      const start = () => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref();
      if (signal.aborted) start();
      else signal.addEventListener("abort", start, { once: true });
    });

    while (!signal.aborted) {
      poked = false;
      let processed = 0;
      const batch = this.runOnce().then(
        (n) => void (processed = n),
        (e) => this.deps.log.error("outbox claim failed", { err: String(e) }),
      );
      await Promise.race([batch, graceAfterAbort]);
      if (signal.aborted) break;
      if (processed >= CLAIM_LIMIT || poked) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, pollMs);
        function done() {
          clearTimeout(timer);
          wake = null;
          resolve();
        }
        wake = done;
      });
    }
  }
}

/** Turns ka:events:outbox messages into nudges until the signal aborts. Subscribes on the given connection. */
export async function* redisNudges(subscriber: Redis, signal: AbortSignal): AsyncGenerator<void> {
  let pending = false;
  let wake: (() => void) | null = null;
  const onMessage = (channel: string) => {
    if (channel !== OUTBOX_EVENTS) return;
    pending = true;
    wake?.();
  };
  const onAbort = () => wake?.();
  subscriber.on("message", onMessage);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await subscriber.subscribe(OUTBOX_EVENTS);
    while (!signal.aborted) {
      if (!pending) await new Promise<void>((r) => (wake = r));
      wake = null;
      if (signal.aborted) return;
      pending = false;
      yield;
    }
  } finally {
    subscriber.off("message", onMessage);
    signal.removeEventListener("abort", onAbort);
  }
}
