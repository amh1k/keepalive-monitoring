// A change by a connected app: its limit, its place in the list, its marks and its mail (docs/PRODUCT_SPEC.md 4.13).
// Everything but the limit happens in the transaction of the change.
import { randomUUID } from "node:crypto";
import type { Deps } from "../app.js";
import type { Connection } from "../connect/access.js";
import { HttpError, someErrorInChain } from "../lib/errors.js";
import { AAD_CHANGED_TARGET, encrypt } from "../lib/secrets.js";
import { link, oneLine } from "../mcp/text.js";
import type { MonitorRow } from "../monitors/views.js";
import { mailChange } from "./mail.js";
import { hidesOutages, type Mailed, type Reason } from "./outages.js";
import {
  COLUMNS, isHeartbeatSetting, MONITOR_SETTINGS, type Patch, patched, sameValue, SCHEDULE, type Setting, SETTINGS, settingsOf,
} from "./settings.js";
import type { AckWork, Before, CreateWork, Marks, Tx, UpdateWork } from "./work.js";

/** Changes an hour. Failed tries count too. */
export const PER_CONNECTION = 20;
export const PER_USER = 40;

/** Longer than any normal change, so whoever waits this long waits for something stuck. */
const LOCK_TIMEOUT = "5s";
/** 40 changes at the same moment wait in a queue at the user's row. */
export const TRANSACTION = { maxWait: 15_000, timeout: 30_000 };

export const setLockTimeout = (tx: Tx) => tx.$queryRaw`SELECT set_config('lock_timeout', ${LOCK_TIMEOUT}, true) AS x`;

const ended = () => new HttpError(403, "CONNECTION_ENDED", "This connection was removed or can't change monitors any more");

/** A lock that didn't come, a deadlock, or no free place for a transaction (Prisma's P2028). */
const isBusy = (err: unknown): boolean => someErrorInChain(err, (e) =>
  ["55P03", "40P01", "P2028", "P2034"].some((c) => e.code === c || e.originalCode === c));

export async function orTryAgain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isBusy(err)) throw new HttpError(503, "TRY_LATER", "Another change is still running. Try again shortly");
    throw err;
  }
}

/** Counts one try. Call it before anything leaves the server: a DNS lookup tells its name server something. */
export async function reserveWrite(deps: Deps, userId: string, by: Connection): Promise<void> {
  const [r] = await orTryAgain(() => deps.prisma.$queryRaw<{ result: string; free_at: Date | null }[]>`
    SELECT result, free_at FROM reserve_app_write(${userId}::uuid, ${by.grantId}::uuid, ${PER_CONNECTION}::int, ${PER_USER}::int)`);
  if (r?.result === "ok") return;
  if (!r?.free_at) throw ended();
  const at = new Date(Math.ceil(r.free_at.getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const limit = r.result === "grant_limit" ? `A connection can make ${PER_CONNECTION} changes` : `All connections of an account together can make ${PER_USER} changes`;
  throw new HttpError(429, "CHANGE_LIMIT", `${limit} an hour, and failed tries count. The next one is possible at ${at}`);
}

export type ChangeKind = "CREATED" | "UPDATED" | "PAUSED" | "RESUMED" | "ACKNOWLEDGED";
/** monitor_changes.changes. `by`: the app's change that wrote the old value. */
export type StoredChanges = { [S in Setting]?: { from: unknown; to: unknown; by: string | null } };

/** Whether a request can leave this server with something the app must not send elsewhere. */
const holdsSecrets = (m: MonitorRow): boolean => m.headers_enc !== null || m.body !== null || /[?#]/.test(m.target ?? "");

export class AppChange implements CreateWork, UpdateWork, AckWork {
  readonly id = randomUUID();
  readonly options = TRANSACTION;
  readonly dns = true;
  /** Whether anything was written. */
  changed = false;

  constructor(private readonly deps: Deps, private readonly userId: string, private readonly by: Connection, private readonly kind: ChangeKind) {}

  async begin(tx: Tx): Promise<void> {
    await setLockTimeout(tx);
    await tx.$queryRaw`SELECT 1 AS x FROM users WHERE id = ${this.userId}::uuid FOR NO KEY UPDATE`;
    // Held to the end: Remove and a password reset wait for this change, and what comes after them finds no grant.
    const alive = await tx.$queryRaw<unknown[]>`
      SELECT 1 AS x FROM oauth_grants
      WHERE id = ${this.by.grantId}::uuid AND user_id = ${this.userId}::uuid AND access = 'write'
        AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE`;
    if (alive.length !== 1) throw ended();
  }

  check(row: MonitorRow, patch: Patch): void {
    if (!holdsSecrets(row)) return;
    if (patch.target === undefined && patch.keyword === undefined && patch.keywordMode === undefined) return;
    throw new HttpError(403, "WEBSITE_ONLY",
      "This monitor sends request headers or a body, or its address has a query string. Its address and keyword can only be changed on the website");
  }

  async created(tx: Tx, row: MonitorRow): Promise<Marks> {
    const made = settingsOf(row, null);
    const changes: StoredChanges = {};
    const marks: Marks = {};
    for (const s of MONITOR_SETTINGS) {
      marks[COLUMNS[s]] = this.id;
      if (s !== "paused" && made[s] !== null) changes[s] = { from: null, to: made[s], by: null };
    }
    await this.store(tx, row.id, { changes, reasons: [] });
    return marks;
  }

  async record(tx: Tx, before: Before, patch: Patch): Promise<{ monitor: Marks; heartbeat: Marks } | null> {
    const old = settingsOf(before.monitor, before.heartbeat);
    const now = patched(old, patch);
    const differs = SETTINGS.filter((s) => !sameValue(old[s], now[s]));
    if (differs.length === 0) return null;
    const written = differs.some((s) => SCHEDULE.includes(s)) ? [...new Set([...differs, ...SCHEDULE])] : differs;

    const marks = { monitor: { ...before.monitor.set_by_app }, heartbeat: { ...before.heartbeat?.set_by_app } };
    const changes: StoredChanges = {};
    for (const s of written) {
      const of = isHeartbeatSetting(s) ? marks.heartbeat : marks.monitor;
      changes[s] = { from: old[s], to: now[s], by: of[COLUMNS[s]] ?? null };
      of[COLUMNS[s]] = this.id;
    }
    // The list shows an address cut, as everywhere outside the web app's own form. Undo needs all of it.
    const shown = link(old.target, 300);
    const cut = changes.target !== undefined && shown !== old.target;
    if (cut) changes.target!.from = shown;

    const reasons = hidesOutages(old, now);
    await this.store(tx, before.monitor.id, { changes, reasons, target: cut ? old.target : null });
    const what: Mailed[] = sameValue(old.name, now.name) ? reasons : [...reasons, "name"];
    if (what.length > 0) {
      // The name before the change: the user knows it, and a new one is the app's text.
      const named = before.monitor.set_by_app.name === undefined;
      await mailChange(this.deps, tx, this.userId, {
        at: new Date().toISOString(), app: this.by.appHost, monitorId: before.monitor.id, monitor: named ? oneLine(old.name, 100) : null, what,
      });
    }
    return marks;
  }

  async acknowledged(tx: Tx, monitorId: string, incidentId: string): Promise<void> {
    await this.store(tx, monitorId, { changes: {}, reasons: [], incidentId });
  }

  private async store(
    tx: Tx, monitorId: string, c: { changes: StoredChanges; reasons: Reason[]; target?: string | null; incidentId?: string },
  ): Promise<void> {
    const sealed = c.target == null ? null : encrypt(this.deps.config.encKeys, Buffer.from(c.target, "utf8"), AAD_CHANGED_TARGET);
    await tx.$executeRaw`
      INSERT INTO monitor_changes (id, user_id, monitor_id, grant_id, app_name, app_host, kind, incident_id, changes, sealed, sealed_key, risky)
      VALUES (${this.id}::uuid, ${this.userId}::uuid, ${monitorId}::uuid, ${this.by.grantId}::uuid, ${this.by.appName}, ${this.by.appHost},
              ${this.kind}, ${c.incidentId ?? null}::uuid, ${JSON.stringify(c.changes)}::jsonb, ${sealed && new Uint8Array(sealed.data)},
              ${sealed?.keyId ?? null}::smallint, ${c.reasons.length > 0})`;
    this.changed = true;
  }
}
