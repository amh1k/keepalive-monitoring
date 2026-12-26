// The list of what connected apps changed, and Undo (docs/PRODUCT_SPEC.md 4.13).
import { Prisma } from "../../generated/prisma/client.js";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { AAD_CHANGED_TARGET, decrypt } from "../lib/secrets.js";
import type { UpdateHeartbeat, UpdateMonitor } from "../monitors/schemas.js";
import { MONITOR_COLUMNS, setPaused, updateHeartbeat, updateMonitor } from "../monitors/service.js";
import { type ChangeKind, orTryAgain, setLockTimeout, type StoredChanges, TRANSACTION } from "./app.js";
import { COLUMNS, isHeartbeatSetting, LABELS, type Patch, sameValue, SCHEDULE, type Setting, settingsOf } from "./settings.js";
import type { Before, Marks, Tx, UpdateWork } from "./work.js";

const PAGE = 50;

type User = { id: string; isGuest: boolean };

type Row = {
  id: string; at: Date; kind: ChangeKind; monitor_id: string; app_name: string; app_host: string | null; incident_id: string | null;
  changes: StoredChanges; sealed: Uint8Array | null; sealed_key: number | null; risky: boolean; undone_at: Date | null;
};

export type ChangeView = {
  id: string; at: string; kind: ChangeKind; monitor: { id: string; name: string; deleted: boolean };
  app: { name: string; host: string | null }; incidentId: string | null; changes: Record<string, { from: unknown; to: unknown }>;
  risky: boolean; undoneAt: string | null; undo: "possible" | "done" | "never" | "changed";
};

const SELECT = Prisma.sql`
  SELECT id::text AS id, at, kind, monitor_id::text AS monitor_id, app_name, app_host, incident_id::text AS incident_id, changes,
         sealed, sealed_key, risky, undone_at
  FROM monitor_changes`;

const notFound = () => new HttpError(404, "NOT_FOUND", "Change not found");

/** What must still be as the change left it. A new monitor is undone by pausing it. */
const left = (c: Row): StoredChanges => (c.kind === "CREATED" ? { paused: { from: null, to: false, by: null } } : c.changes);

/**
 * The first setting that somebody changed since, whatever it is now. The mark says who wrote the column last. The
 * value is compared too, so that a wrong mark can't bring back an old value over the user's.
 */
function changedSince(c: Row, now: Before): Setting | undefined {
  const settings = settingsOf(now.monitor, now.heartbeat);
  return (Object.entries(left(c)) as [Setting, { to: unknown }][]).find(([s, { to }]) => {
    const marks = isHeartbeatSetting(s) ? now.heartbeat?.set_by_app : now.monitor.set_by_app;
    return marks?.[COLUMNS[s]] !== c.id || !sameValue(settings[s], to);
  })?.[0];
}

type Current = Before & { deleted: boolean };

async function currentOf(deps: Deps, userId: string, ids: string[]): Promise<Map<string, Current>> {
  const [monitors, heartbeats] = await Promise.all([
    deps.prisma.monitors.findMany({
      where: { id: { in: ids }, user_id: userId }, select: { ...MONITOR_COLUMNS, set_by_app: true, deleted_at: true },
    }),
    deps.prisma.heartbeats.findMany({
      where: { monitor_id: { in: ids }, monitors: { user_id: userId } },
      select: { monitor_id: true, period_s: true, cron_expr: true, timezone: true, grace_s: true, set_by_app: true },
    }),
  ]);
  const schedules = new Map(heartbeats.map((h) => [h.monitor_id, h]));
  return new Map(monitors.map(({ deleted_at, ...m }) =>
    [m.id, { monitor: m, heartbeat: schedules.get(m.id) ?? null, deleted: deleted_at !== null } as Current]));
}

function undoOf(c: Row, now: Current): ChangeView["undo"] {
  if (c.undone_at) return "done";
  if (c.kind === "ACKNOWLEDGED" || now.deleted) return "never";
  return changedSince(c, now) === undefined ? "possible" : "changed";
}

function view(c: Row, now: Current): ChangeView {
  // Of the schedule all three parts are stored, also the ones that stayed the same.
  const shown = Object.entries(c.changes).filter(([, { from, to }]) => !sameValue(from, to));
  return {
    id: c.id, at: c.at.toISOString(), kind: c.kind, monitor: { id: c.monitor_id, name: now.monitor.name, deleted: now.deleted },
    app: { name: c.app_name, host: c.app_host }, incidentId: c.incident_id,
    changes: Object.fromEntries(shown.map(([s, { from, to }]) => [s, { from, to }])),
    risky: c.risky, undoneAt: c.undone_at?.toISOString() ?? null, undo: undoOf(c, now),
  };
}

async function views(deps: Deps, userId: string, rows: Row[]): Promise<ChangeView[]> {
  const now = await currentOf(deps, userId, [...new Set(rows.map((r) => r.monitor_id))]);
  // A monitor that is gone took its changes with it.
  return rows.flatMap((r) => (now.has(r.monitor_id) ? [view(r, now.get(r.monitor_id)!)] : []));
}

/** Newest first. `before`: the last id of the page before this one. */
export async function listChanges(
  deps: Deps, userId: string, before?: string,
): Promise<{ changes: ChangeView[]; more: boolean; unseenRisky: number }> {
  const older = before === undefined ? Prisma.empty
    : Prisma.sql`AND (at, id) < (SELECT b.at, b.id FROM monitor_changes b WHERE b.id = ${before}::uuid AND b.user_id = ${userId}::uuid)`;
  const [rows, unseen] = await Promise.all([
    deps.prisma.$queryRaw<Row[]>`
      ${SELECT} WHERE user_id = ${userId}::uuid ${older} ORDER BY at DESC, id DESC LIMIT ${PAGE + 1}`,
    countUnseen(deps, userId),
  ]);
  return { changes: await views(deps, userId, rows.slice(0, PAGE)), more: rows.length > PAGE, unseenRisky: unseen };
}

const countUnseen = async (deps: Deps, userId: string): Promise<number> => {
  const [r] = await deps.prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM monitor_changes c JOIN users u ON u.id = c.user_id
    WHERE c.user_id = ${userId}::uuid AND c.risky AND c.undone_at IS NULL AND c.at > coalesce(u.app_changes_seen_at, '-infinity')`;
  return r?.n ?? 0;
};

/**
 * Up to the newest change the page showed: a later one stays unseen. A user's changes have rising times, because they
 * queue at the user's row. Answers how many are still unseen.
 */
export async function markSeen(deps: Deps, userId: string, newest: string): Promise<number> {
  await deps.prisma.$executeRaw`
    UPDATE users SET app_changes_seen_at = c.at
    FROM monitor_changes c
    WHERE users.id = ${userId}::uuid AND c.id = ${newest}::uuid AND c.user_id = users.id
      AND c.at > coalesce(app_changes_seen_at, '-infinity')`;
  return countUnseen(deps, userId);
}

class Undo implements UpdateWork {
  readonly options = TRANSACTION;
  /** The old address must come back while its DNS is down. The probe checks it again whenever it connects. */
  readonly dns = false;

  constructor(private readonly userId: string, private readonly change: Row) {}

  async begin(tx: Tx): Promise<void> {
    await setLockTimeout(tx);
    await tx.$queryRaw`SELECT 1 AS x FROM users WHERE id = ${this.userId}::uuid FOR NO KEY UPDATE`;
  }

  check(): void {}

  async record(tx: Tx, before: Before): Promise<{ monitor: Marks; heartbeat: Marks }> {
    const { change } = this;
    // With the monitor locked: of two at the same time, the second waits and finds it undone.
    const once = await tx.$executeRaw`
      UPDATE monitor_changes SET undone_at = clock_timestamp()
      WHERE id = ${change.id}::uuid AND user_id = ${this.userId}::uuid AND undone_at IS NULL`;
    if (once !== 1) throw alreadyUndone();
    const other = changedSince(change, before);
    if (other) {
      throw new HttpError(409, "CHANGED_SINCE", `This can't be undone, because a setting was changed since: ${LABELS[other]}`);
    }
    // The old address is an app's too, and the user has added headers or a body for the address of now.
    if (change.changes.target?.by && (before.monitor.headers_enc !== null || before.monitor.body !== null)) {
      throw new HttpError(409, "TARGET_SET_BY_APP",
        "The address before this change was set by an app too, and this monitor sends headers or a body. Set the address in the monitor's form");
    }
    const marks = { monitor: { ...before.monitor.set_by_app }, heartbeat: { ...before.heartbeat?.set_by_app } };
    for (const [s, { by }] of Object.entries(left(change)) as [Setting, { by: string | null }][]) {
      const of = isHeartbeatSetting(s) ? marks.heartbeat : marks.monitor;
      if (by) of[COLUMNS[s]] = by;
      else delete of[COLUMNS[s]];
    }
    return marks;
  }
}

const alreadyUndone = () => new HttpError(409, "ALREADY_UNDONE", "This change was already undone");

/** The settings as they were before the change. */
function oldSettings(deps: Deps, c: Row): Patch {
  const patch = Object.fromEntries(
    Object.entries(c.changes).filter(([s]) => !SCHEDULE.includes(s as Setting)).map(([s, { from }]) => [s, from])) as Patch;
  if (c.sealed) patch.target = decrypt(deps.config.encKeys, c.sealed_key!, c.sealed, AAD_CHANGED_TARGET).toString("utf8");
  const { periodS, cronExpr, timezone } = c.changes;
  if (periodS?.from != null) patch.periodS = periodS.from as number;
  else if (cronExpr?.from != null) Object.assign(patch, { cronExpr: cronExpr.from, timezone: timezone!.from });
  return patch;
}

async function load(deps: Deps, userId: string, id: string): Promise<Row> {
  const [row] = await deps.prisma.$queryRaw<Row[]>`${SELECT} WHERE id = ${id}::uuid AND user_id = ${userId}::uuid`;
  if (!row) throw notFound();
  return row;
}

export async function undoChange(deps: Deps, user: User, id: string): Promise<ChangeView> {
  const change = await load(deps, user.id, id);
  if (change.undone_at) throw alreadyUndone();
  if (change.kind === "ACKNOWLEDGED") throw new HttpError(409, "NOT_UNDOABLE", "An acknowledged incident can't be opened again");
  const work = new Undo(user.id, change);
  const monitorId = change.monitor_id;
  await orTryAgain<unknown>(() => {
    if (change.kind !== "UPDATED") return setPaused(deps, user.id, monitorId, change.kind !== "PAUSED", work);
    const patch = oldSettings(deps, change);
    return Object.keys(change.changes).some((s) => isHeartbeatSetting(s as Setting))
      ? updateHeartbeat(deps, user.id, monitorId, patch as UpdateHeartbeat, work)
      : updateMonitor(deps, user, monitorId, patch as UpdateMonitor, work);
  });
  const [undone] = await views(deps, user.id, [await load(deps, user.id, id)]);
  if (!undone) throw notFound();
  return undone;
}
