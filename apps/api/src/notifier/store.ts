// The notifier's database access (DATABASE 5.5, D52). Runs as ka_notifier_svc: it can read channels and
// the outbox, write the outbox, alert_deliveries and incident_events, and nothing else.
import type pg from "pg";
import { skipNote } from "../alerts/status.js";
import { isUrgent } from "../changes/outages.js";
import type { AccountMailPayload } from "../lib/accountmail.js";
import type { ChannelType } from "../lib/channels.js";
import { AAD_CHANNEL_CONFIG, AAD_CHANNEL_SECRET, decrypt, type KeyRing } from "../lib/secrets.js";
import { CLAIM_LIMIT, LEASE_MS, MAX_ATTEMPTS, retryDelay, PER_CHANNEL_CLAIM } from "./backoff.js";
import type { ChannelRow, OutboxRow, Outcome, ResolvedChannel } from "./types.js";

const CHANNEL_TTL_MS = 30_000;
const MAX_ERROR = 1024;

const clip = (s: string) => (s.length > MAX_ERROR ? s.slice(0, MAX_ERROR) : s);

type DbOutbox = {
  id: string; idempotency_key: string; user_id: string; channel_id: string | null; incident_id: string | null;
  event_type: OutboxRow["eventType"]; payload: unknown; traceparent: string | null; status: string;
  attempts: number; claimed_by: string; created_at: Date;
};

const toRow = (r: DbOutbox): OutboxRow => ({
  id: r.id,
  idempotencyKey: r.idempotency_key,
  userId: r.user_id,
  channelId: r.channel_id,
  incidentId: r.incident_id,
  eventType: r.event_type,
  payload: r.payload,
  traceparent: r.traceparent,
  status: r.status,
  attempts: r.attempts,
  claimedBy: r.claimed_by,
  createdAt: r.created_at,
});

export type FinishOptions = {
  /** False for decisions made without a send (a poison row): no alert_deliveries row. Default true. */
  attempted?: boolean;
};

export class OutboxStore {
  private cache = new Map<string, { at: number; row: ChannelRow | null }>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly notifierId: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Restarts a claimed row's lease just before sending; false when another claim has taken it. */
  async renew(row: OutboxRow): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE outbox SET next_attempt_at = now() + make_interval(secs => $4::double precision / 1000)
       WHERE id = $1 AND claimed_by = $2 AND attempts = $3 AND status = 'SENDING'`,
      [row.id, row.claimedBy, row.attempts, LEASE_MS],
    );
    return rowCount === 1;
  }

  /** DATABASE 5.5: due PENDING rows and SENDING rows whose lease ran out, oldest due first. */
  async claim(limit = CLAIM_LIMIT): Promise<OutboxRow[]> {
    const { rows } = await this.pool.query<DbOutbox & { due_at: Date }>(
      // At most PER_CHANNEL_CLAIM rows per channel (window functions can't sit beside FOR UPDATE, hence two steps).
      `WITH cand AS (
         SELECT id, channel_id, next_attempt_at FROM outbox
         WHERE status IN ('PENDING', 'SENDING') AND next_attempt_at <= now()
         ORDER BY next_attempt_at
         LIMIT $2 * 10
         FOR UPDATE SKIP LOCKED
       ), due AS (
         SELECT id, next_attempt_at AS due_at FROM (
           SELECT id, next_attempt_at,
                  row_number() OVER (PARTITION BY coalesce(channel_id, id) ORDER BY next_attempt_at, id) AS rn
           FROM cand
         ) ranked
         WHERE rn <= $4
         ORDER BY next_attempt_at
         LIMIT $2
       )
       UPDATE outbox o
       SET status = 'SENDING', attempts = o.attempts + 1,
           next_attempt_at = now() + make_interval(secs => $3::double precision / 1000), claimed_by = $1
       FROM due WHERE o.id = due.id
       RETURNING o.id, o.idempotency_key, o.user_id, o.channel_id, o.incident_id, o.event_type, o.payload,
                 o.traceparent, o.status, o.attempts, o.claimed_by, o.created_at, due.due_at`,
      [this.notifierId, limit, LEASE_MS, PER_CHANNEL_CLAIM],
    );
    // RETURNING doesn't keep the CTE's order.
    return rows
      .sort((a, b) => a.due_at.getTime() - b.due_at.getTime() || a.created_at.getTime() - b.created_at.getTime())
      .map(toRow);
  }

  /**
   * How long a mail about apps' changes must still wait: an hour after the user's last one, and at most 4 in 24
   * hours. One about a pause or another address waits for the hour only. Asked just before sending, because a
   * second row can appear while the first is being sent or was put off.
   */
  async appChangesWaitMs(row: OutboxRow): Promise<number> {
    const changes = (row.payload as Partial<AccountMailPayload> | null)?.changes ?? [];
    const { rows } = await this.pool.query<{ ms: number | null }>(
      `SELECT (extract(epoch FROM greatest(max(delivered_at) + INTERVAL '1 hour',
                 CASE WHEN NOT $2::boolean THEN (array_agg(delivered_at ORDER BY delivered_at DESC))[4] END + INTERVAL '24 hours') - now()) * 1000)::float8 AS ms
       FROM outbox
       WHERE status = 'DELIVERED' AND delivered_at > now() - INTERVAL '24 hours' AND user_id = $1 AND channel_id IS NULL
         AND payload->>'kind' = 'app_changes'`,
      [row.userId, changes.some((c) => isUrgent(c.what))],
    );
    return Math.max(0, Math.ceil(rows[0]?.ms ?? 0));
  }

  async alreadyDelivered(key: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      "SELECT 1 FROM alert_deliveries WHERE idempotency_key = $1 AND delivered",
      [key],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Whether the incident's RECOVERED on this channel is done. One that was skipped counts too: nothing more
   * will be sent about the incident, so a DOWN sent now would never be followed by the news that it is over.
   */
  async recoveredDelivered(incidentId: string, channelId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM outbox
       WHERE incident_id = $1 AND channel_id = $2 AND event_type = 'RECOVERED' AND status = 'DELIVERED'
       LIMIT 1`,
      [incidentId, channelId],
    );
    return (rowCount ?? 0) > 0;
  }

  /** The channel row, cached for 30 s. Null when it was deleted. */
  async channel(id: string): Promise<ChannelRow | null> {
    const t = this.now().getTime();
    const hit = this.cache.get(id);
    if (hit && t - hit.at < CHANNEL_TTL_MS) return hit.row;
    const { rows } = await this.pool.query(
      `SELECT id, user_id, type, name, enabled, is_demo_feed, verified_at, config_enc, enc_key_id, signing_secret_enc
       FROM notification_channels WHERE id = $1`,
      [id],
    );
    const r = rows[0];
    const row: ChannelRow | null = r
      ? {
          id: r.id, userId: r.user_id, type: r.type as ChannelType, name: r.name, enabled: r.enabled,
          isDemoFeed: r.is_demo_feed, verifiedAt: r.verified_at, configEnc: r.config_enc, encKeyId: r.enc_key_id,
          signingSecretEnc: r.signing_secret_enc,
        }
      : null;
    this.cache.set(id, { at: t, row });
    return row;
  }

  /**
   * Records the outcome of one claim in one transaction. Every write to the outbox row is conditional on
   * this claim (id, claimed_by, attempts, SENDING): a worker whose lease ran out gets "stale" and changes
   * nothing but the alert_deliveries log of its own attempt.
   */
  async finish(row: OutboxRow, outcome: Outcome, channelType: string, opts: FinishOptions = {}): Promise<"applied" | "stale"> {
    const attempted = opts.attempted !== false &&
      (outcome.kind === "delivered" || outcome.kind === "retry" || outcome.kind === "failed");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (attempted) {
        const o = outcome as Exclude<Outcome, { kind: "skipped" } | { kind: "deferred" }>;
        await client.query(
          `INSERT INTO alert_deliveries
             (outbox_id, idempotency_key, user_id, channel_id, attempt, delivered, http_status, latency_ms, error)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (idempotency_key) WHERE delivered DO NOTHING`,
          [row.id, row.idempotencyKey, row.userId, row.channelId, Math.max(row.attempts, 1), o.kind === "delivered",
            o.httpStatus ?? null, o.latencyMs == null ? null : Math.round(o.latencyMs),
            o.kind === "delivered" ? null : clip(o.error)],
        );
      }

      const claim = "WHERE id = $1 AND claimed_by = $2 AND attempts = $3 AND status = 'SENDING'";
      const base = [row.id, row.claimedBy, row.attempts];
      let sql: string;
      let params: unknown[];
      let event: "ALERT_DELIVERED" | "ALERT_FAILED" | null = null;
      let error: string | null = null;
      switch (outcome.kind) {
        case "delivered":
          sql = `UPDATE outbox SET status = 'DELIVERED', delivered_at = now(), last_error = NULL ${claim}`;
          params = base;
          event = "ALERT_DELIVERED";
          break;
        case "skipped":
          sql = `UPDATE outbox SET status = 'DELIVERED', delivered_at = now(), last_error = $4 ${claim}`;
          params = [...base, clip(skipNote(outcome.reason))];
          break;
        case "deferred":
          sql = `UPDATE outbox SET status = 'PENDING', attempts = attempts - 1,
                   next_attempt_at = now() + make_interval(secs => $4::double precision / 1000) ${claim}`;
          params = [...base, Math.max(0, outcome.delayMs)];
          break;
        case "retry":
          if (row.attempts < MAX_ATTEMPTS) {
            sql = `UPDATE outbox SET status = 'PENDING', last_error = $4,
                     next_attempt_at = now() + make_interval(secs => $5::double precision / 1000) ${claim}`;
            params = [...base, clip(outcome.error), retryDelay(row.attempts, outcome.retryAfterMs)];
            break;
          }
        // The last attempt: give up.
        // falls through
        case "failed":
          error = outcome.error;
          sql = `UPDATE outbox SET status = 'FAILED', last_error = $4 ${claim}`;
          params = [...base, clip(outcome.error)];
          event = "ALERT_FAILED";
          break;
      }
      const res = await client.query(sql, params);
      if (!res.rowCount) {
        await client.query("COMMIT");
        return "stale";
      }
      if (event && row.incidentId) {
        const o = outcome as { httpStatus?: number };
        await client.query(
          "INSERT INTO incident_events (incident_id, kind, data) VALUES ($1, $2, $3)",
          [row.incidentId, event, JSON.stringify({
            channel_id: row.channelId, channel_type: channelType, event_type: row.eventType,
            attempts: row.attempts, http_status: o.httpStatus ?? null, ...(error ? { error: clip(error) } : {}),
          })],
        );
      }
      await client.query("COMMIT");
      return "applied";
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async counts(): Promise<{ PENDING: number; SENDING: number; FAILED: number }> {
    const { rows } = await this.pool.query<{ status: string; n: string }>(
      "SELECT status, count(*) AS n FROM outbox WHERE status IN ('PENDING', 'SENDING', 'FAILED') GROUP BY status",
    );
    const out = { PENDING: 0, SENDING: 0, FAILED: 0 };
    for (const r of rows) out[r.status as keyof typeof out] = Number(r.n);
    return out;
  }
}

/** Decrypts a channel's config and signing secret. Throws on a bad key id or tag. */
export function createChannelResolver(ring: KeyRing): (ch: ChannelRow) => ResolvedChannel {
  return (ch) => {
    const { configEnc, signingSecretEnc, ...rest } = ch;
    const config = JSON.parse(decrypt(ring, ch.encKeyId, configEnc, AAD_CHANNEL_CONFIG).toString("utf8"));
    if (typeof config !== "object" || config === null) throw new Error("channel config is not an object");
    const signingSecret = signingSecretEnc ? decrypt(ring, ch.encKeyId, signingSecretEnc, AAD_CHANNEL_SECRET) : undefined;
    return { ...rest, config, ...(signingSecret ? { signingSecret } : {}) };
  };
}
