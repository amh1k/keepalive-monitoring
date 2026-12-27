// "Connected apps" in Settings.
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { type Access, hostOf } from "./access.js";

/**
 * `host` null: the app only registered, and nobody vouches for its name; then `returnHost` says where its answer went.
 * `monitors` null: all. A list holds only the ones that still exist.
 */
export type ConnectionView = {
  id: string; name: string; host: string | null; returnHost: string | null; access: Access; monitors: { id: string; name: string }[] | null;
  createdAt: Date; lastUsedAt: Date | null;
};
type Row = {
  id: string; client_id: string; client_name: string; app_host: string | null; access: Access; monitors: { id: string; name: string }[] | null;
  created_at: Date; last_used_at: Date | null;
};

/** The apps that still have access to the user's account. */
export async function listConnections(deps: Deps, userId: string): Promise<ConnectionView[]> {
  const rows = await deps.prisma.$queryRaw<Row[]>`
    SELECT g.id::text AS id, g.client_id, g.client_name, g.app_host, g.access, g.created_at, g.last_used_at,
           CASE WHEN g.monitor_ids IS NOT NULL THEN COALESCE((
             SELECT jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name) ORDER BY m.name, m.id) FROM monitors m
             WHERE m.id = ANY(g.monitor_ids) AND m.user_id = g.user_id AND m.deleted_at IS NULL), '[]') END AS monitors
    FROM oauth_grants g
    WHERE g.user_id = ${userId}::uuid AND g.revoked_at IS NULL AND g.expires_at > now()
    ORDER BY g.created_at, g.id`;
  return rows.map((r) => ({
    id: r.id, name: r.client_name, host: hostOf(r.client_id), returnHost: r.app_host, access: r.access, monitors: r.monitors,
    createdAt: r.created_at, lastUsedAt: r.last_used_at,
  }));
}

export async function removeConnection(deps: Deps, userId: string, id: string): Promise<void> {
  const count = await deps.prisma.$executeRaw`
    UPDATE oauth_grants SET revoked_at = now() WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND revoked_at IS NULL`;
  if (count !== 1) throw new HttpError(404, "NOT_FOUND", "Connected app not found");
}
