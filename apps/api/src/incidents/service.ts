import { Prisma } from "../../generated/prisma/client.js";
import { publicStatus } from "../alerts/status.js";
import type { Deps } from "../app.js";
import type { AckWork } from "../changes/work.js";
import { HttpError } from "../lib/errors.js";
import { verifyLink } from "../lib/links.js";
import { among, sees, type Visible } from "../monitors/visible.js";
import {
  type IncidentAlert, type IncidentDetail, type IncidentRow, incidentView, type IncidentView, type TimelineEvent,
} from "./views.js";

type User = { id: string; isGuest: boolean };

const notFound = () => new HttpError(404, "NOT_FOUND", "Incident not found");

const SELECT = Prisma.sql`
  SELECT i.id, i.monitor_id, m.name AS monitor_name, i.status::text AS status, i.first_failure_at, i.opened_at,
         i.acknowledged_at, i.resolved_at, i.error_class, i.failing_regions, i.summary
  FROM incidents i JOIN monitors m ON m.id = i.monitor_id`;

async function loadOne(deps: Deps, id: string, userId?: string): Promise<IncidentRow | undefined> {
  const owner = userId ? Prisma.sql`AND i.user_id = ${userId}::uuid` : Prisma.empty;
  const rows = await deps.prisma.$queryRaw<IncidentRow[]>`${SELECT} WHERE i.id = ${id}::uuid ${owner}`;
  return rows[0];
}

/** `monitors`: which ones the answer may be about. The limit counts after it. */
export async function listIncidents(
  deps: Deps, userId: string, q: { monitors: Visible; status: "open" | "all"; monitorId?: string; limit: number },
): Promise<IncidentView[]> {
  const open = q.status === "open" ? Prisma.sql`AND i.status <> 'RESOLVED'` : Prisma.empty;
  const mon = q.monitorId ? Prisma.sql`AND i.monitor_id = ${q.monitorId}::uuid` : Prisma.empty;
  const rows = await deps.prisma.$queryRaw<IncidentRow[]>`
    ${SELECT} WHERE i.user_id = ${userId}::uuid ${among(q.monitors, Prisma.sql`i.monitor_id`)} ${open} ${mon}
    ORDER BY i.opened_at DESC, i.id DESC LIMIT ${q.limit}`;
  return rows.map(incidentView);
}

type AlertRow = Parameters<typeof publicStatus>[0] & {
  id: string; channel_id: string; channel_name: string; channel_type: string; event: IncidentAlert["event"]; attempts: number;
};
type EventRow = { id: bigint; at: Date; kind: string; actor_user_id: string | null; data: Record<string, unknown> };

const timelineEvent = (e: EventRow): TimelineEvent => ({
  id: String(e.id), at: e.at.toISOString(), kind: e.kind,
  actor: e.actor_user_id ? "user" : e.data?.via === "link" ? "link" : "system",
  data: e.data ?? {},
});

/** One of the user's incidents, unless its monitor isn't in `monitors`: that is the same 404. */
export async function findIncident(deps: Deps, userId: string, id: string, monitors: Visible): Promise<IncidentView> {
  const row = await loadOne(deps, id, userId);
  if (!row || !sees(monitors, row.monitor_id)) throw notFound();
  return incidentView(row);
}

export async function getIncident(deps: Deps, userId: string, id: string, monitors: Visible): Promise<IncidentDetail> {
  const incident = await findIncident(deps, userId, id, monitors);
  const [events, alerts, deploys] = await Promise.all([
    deps.prisma.$queryRaw<EventRow[]>`
      SELECT id, at, kind::text AS kind, actor_user_id, data FROM incident_events
      WHERE incident_id = ${id}::uuid ORDER BY at, id`,
    deps.prisma.$queryRaw<AlertRow[]>`
      SELECT o.id, o.channel_id, c.name AS channel_name, c.type::text AS channel_type, o.event_type::text AS event,
             o.status::text AS status, o.attempts::int AS attempts, o.last_error, o.delivered_at
      FROM outbox o JOIN notification_channels c ON c.id = o.channel_id
      WHERE o.incident_id = ${id}::uuid AND o.user_id = ${userId}::uuid
      ORDER BY o.created_at, o.id`,
    deps.prisma.$queryRaw<{ id: string; service: string; version: string; deployed_at: Date }[]>`
      SELECT d.id, d.service, d.version, d.deployed_at
      FROM incidents i JOIN deploys d ON d.id = i.suspected_deploy_id AND d.user_id = i.user_id
      WHERE i.id = ${id}::uuid AND i.user_id = ${userId}::uuid`,
  ]);
  const deploy = deploys[0];
  return {
    ...incident,
    timeline: events.map(timelineEvent),
    alerts: alerts.map((a): IncidentAlert => ({
      id: a.id, channelId: a.channel_id, channelName: a.channel_name, channelType: a.channel_type, event: a.event,
      attempts: a.attempts, ...publicStatus(a),
    })),
    suspectedDeploy: deploy
      ? { id: deploy.id, service: deploy.service, version: deploy.version, deployedAt: deploy.deployed_at.toISOString() }
      : null,
  };
}

/**
 * D63: a conditional write, so an ack racing a resolution is safe. Acknowledging an incident that is
 * already acknowledged or resolved writes nothing and answers its current state.
 */
async function ack(deps: Deps, id: string, actor: string | null, userId?: string, work?: AckWork): Promise<IncidentRow> {
  const owner = userId ? Prisma.sql`AND user_id = ${userId}::uuid` : Prisma.empty;
  await deps.prisma.$transaction(async (tx) => {
    if (work) {
      await work.begin(tx);
      // The monitor before the incident, as when a monitor is deleted.
      await tx.$queryRaw`
        SELECT 1 AS x FROM monitors m JOIN incidents i ON i.monitor_id = m.id WHERE i.id = ${id}::uuid FOR NO KEY UPDATE OF m`;
    }
    const done = await tx.$queryRaw<{ id: string; monitor_id: string }[]>`
      UPDATE incidents SET status = 'ACKNOWLEDGED', acknowledged_at = now(), acknowledged_by = ${actor}::uuid
      WHERE id = ${id}::uuid ${owner} AND status = 'OPEN' RETURNING id::text AS id, monitor_id::text AS monitor_id`;
    if (done.length) {
      const data = work ? { via: "app" } : actor ? {} : { via: "link" };
      await tx.$executeRaw`
        INSERT INTO incident_events (incident_id, kind, actor_user_id, data)
        VALUES (${id}::uuid, 'ACKNOWLEDGED', ${actor}::uuid, ${JSON.stringify(data)}::jsonb)`;
      await work?.acknowledged(tx, done[0]!.monitor_id, id);
    }
  }, work?.options);
  const row = await loadOne(deps, id, userId);
  if (!row) throw notFound();
  return row;
}

export async function acknowledge(deps: Deps, user: User, id: string, monitors: Visible, work?: AckWork): Promise<IncidentView> {
  await findIncident(deps, user.id, id, monitors);
  return incidentView(await ack(deps, id, user.id, user.id, work));
}

/** Public updates one incident can have. */
export const UPDATE_LIMIT = 20;

/** Adds a public update to the timeline. Events are append-only: a mistake is corrected with another update. */
export async function postUpdate(deps: Deps, userId: string, id: string, message: string): Promise<TimelineEvent> {
  return deps.prisma.$transaction(async (tx) => {
    // Serialises posts per incident, so parallel requests can't overshoot the limit. NO KEY: the evaluator
    // and the notifier can still add their events meanwhile.
    const own = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM incidents WHERE id = ${id}::uuid AND user_id = ${userId}::uuid FOR NO KEY UPDATE`;
    if (!own[0]) throw notFound();
    const [c] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM incident_events WHERE incident_id = ${id}::uuid AND kind = 'STATUS_UPDATE'`;
    if (c!.n >= UPDATE_LIMIT) {
      throw new HttpError(409, "STATUS_UPDATE_LIMIT", `An incident can have at most ${UPDATE_LIMIT} public updates`);
    }
    // clock_timestamp(): now() is when this transaction began, before it waited for the lock.
    const [row] = await tx.$queryRaw<EventRow[]>`
      INSERT INTO incident_events (incident_id, at, kind, actor_user_id, is_public, data)
      VALUES (${id}::uuid, clock_timestamp(), 'STATUS_UPDATE', ${userId}::uuid, true, ${JSON.stringify({ body: message })}::jsonb)
      RETURNING id, at, kind::text AS kind, actor_user_id, data`;
    return timelineEvent(row!);
  });
}

function linkSubject(deps: Deps, token: string): string {
  const check = verifyLink(deps.config.linkSecret, "ack", token);
  if (!check.ok) {
    throw check.reason === "expired"
      ? new HttpError(410, "LINK_EXPIRED", "This link has expired")
      : new HttpError(400, "LINK_INVALID", "This link is not valid");
  }
  if (!/^[0-9a-f-]{36}$/i.test(check.subject)) throw new HttpError(400, "LINK_INVALID", "This link is not valid");
  return check.subject;
}

/** GET /ack/:token: read-only, because chat apps prefetch links (D54). */
export async function incidentForLink(deps: Deps, token: string) {
  const row = await loadOne(deps, linkSubject(deps, token));
  if (!row) throw notFound();
  const v = incidentView(row);
  return { id: v.id, monitorName: v.monitorName, status: v.status, openedAt: v.openedAt, summary: v.summary };
}

export async function acknowledgeByLink(deps: Deps, token: string) {
  const id = linkSubject(deps, token);
  if (!(await loadOne(deps, id))) throw notFound();
  const v = incidentView(await ack(deps, id, null));
  return { id: v.id, status: v.status, acknowledgedAt: v.acknowledgedAt };
}
