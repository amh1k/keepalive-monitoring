// Fixtures for the notifier tests: written through the owner pool, read back by the notifier role.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { AAD_CHANNEL_CONFIG, AAD_CHANNEL_SECRET, encrypt, parseKeyRing } from "../../src/lib/secrets.js";
import { createChannelResolver, OutboxStore } from "../../src/notifier/store.js";
import type { OutboxRow, Outcome, Sender, SenderRegistry } from "../../src/notifier/types.js";
import { ownerDb } from "./helpers.js";
import { env } from "./setup.js";

export const ring = parseKeyRing(`1:${Buffer.alloc(32, 7).toString("base64")}`);
export const resolve = createChannelResolver(ring);

export const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../../proto/testdata/${name}`, import.meta.url), "utf8"));

let notifierPool: pg.Pool | undefined;
export function notifierDb(): pg.Pool {
  return (notifierPool ??= new pg.Pool({ connectionString: env.notifierUrl, max: 6 }));
}
export async function closeNotifierDb() {
  await notifierPool?.end();
  notifierPool = undefined;
}

export const newStore = (id = `test-${randomUUID().slice(0, 8)}`, now?: () => Date) =>
  new OutboxStore(notifierDb(), id, now);

export type World = { userId: string; monitorId: string; incidentId: string };

const users: string[] = [];

export async function makeWorld(): Promise<World> {
  const db = ownerDb();
  const u = await db.query("INSERT INTO users (email) VALUES ($1) RETURNING id", [`notifier-${randomUUID()}@example.io`]);
  const userId = u.rows[0].id as string;
  users.push(userId);
  const m = await db.query(
    "INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'Shop API', 'https://api.shop.example/') RETURNING id",
    [userId],
  );
  const monitorId = m.rows[0].id as string;
  const i = await db.query(
    "INSERT INTO incidents (monitor_id, user_id, first_failure_at, opened_at) VALUES ($1, $2, now() - interval '20 seconds', now()) RETURNING id",
    [monitorId, userId],
  );
  return { userId, monitorId, incidentId: i.rows[0].id };
}

export async function dropWorlds() {
  if (users.length) await ownerDb().query("DELETE FROM users WHERE id = ANY($1::uuid[])", [users.splice(0)]);
}

export async function makeChannel(
  w: World,
  opts: { type?: string; enabled?: boolean; verified?: boolean; config?: object } = {},
): Promise<string> {
  const type = opts.type ?? "WEBHOOK";
  const config = opts.config ?? (type === "EMAIL" ? { to: "a@example.com" } : { url: "https://hooks.example.com/x" });
  const c = encrypt(ring, Buffer.from(JSON.stringify(config)), AAD_CHANNEL_CONFIG);
  const secret = type === "WEBHOOK" ? encrypt(ring, Buffer.alloc(32, 1), AAD_CHANNEL_SECRET).data : null;
  const r = await ownerDb().query(
    `INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id, signing_secret_enc, enabled, verified_at)
     VALUES ($1, $2, 'ch', $3, $4, $5, $6, $7) RETURNING id`,
    [w.userId, type, c.data, c.keyId, secret, opts.enabled ?? true, opts.verified === false ? null : new Date()],
  );
  return r.rows[0].id;
}

export async function addRow(
  w: World,
  channelId: string,
  opts: { event?: OutboxRow["eventType"]; payload?: object; attempts?: number; status?: string; dueIn?: string; key?: string } = {},
): Promise<{ id: string; key: string }> {
  const event = opts.event ?? "DOWN";
  const alert = event === "DOWN" || event === "RECOVERED";
  const key = opts.key ?? (!alert ? `${event === "TEST" ? "test" : "cert"}:${randomUUID()}` : `inc:${w.incidentId}:${event}:0:${channelId}`);
  const payload = opts.payload ??
    (event === "TEST"
      ? { v: 1, event: "TEST", kind: "test", channelName: "ch" }
      : event === "CERT_EXPIRY" ? fixture("notice_payload_cert.json")
      : { ...fixture(`alert_payload_${event === "DOWN" ? "down" : "recovered"}.json`), incidentId: w.incidentId });
  const r = await ownerDb().query(
    `INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, attempts, status, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + $9::interval) RETURNING id`,
    [key, w.userId, channelId, alert ? w.incidentId : null, event, JSON.stringify(payload),
      opts.attempts ?? 0, opts.status ?? "PENDING", opts.dueIn ?? "-1 second"],
  );
  return { id: r.rows[0].id, key };
}

export async function outbox(id: string) {
  return (await ownerDb().query("SELECT *, extract(epoch FROM next_attempt_at - now()) * 1000 AS due_ms FROM outbox WHERE id = $1", [id])).rows[0];
}

export async function expireLease(id: string) {
  await ownerDb().query("UPDATE outbox SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [id]);
}

/** Keeps other test files' leftovers from being claimed by this file's stores. */
export async function clearDue() {
  await ownerDb().query("UPDATE outbox SET next_attempt_at = now() + interval '1 day' WHERE status IN ('PENDING','SENDING')");
}

export type FakeSender = Sender & { calls: OutboxRow[] };
export function fakeSender(fn: (row: OutboxRow) => Promise<Outcome> | Outcome = () => ({ kind: "delivered", httpStatus: 204, latencyMs: 12 })): FakeSender {
  const calls: OutboxRow[] = [];
  return { calls, async send(row) { calls.push(row); return fn(row); } };
}

export function registry(s: Sender): SenderRegistry {
  return { DISCORD: s, SLACK: s, EMAIL: s, WEBHOOK: s };
}
