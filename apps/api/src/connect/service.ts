// "Connected apps" in Settings.
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";

export type ConnectionView = { id: string; name: string; host: string; createdAt: Date; lastUsedAt: Date | null };

/** The apps that can still read the user's account. */
export async function listConnections(deps: Deps, userId: string): Promise<ConnectionView[]> {
  const rows = await deps.prisma.$queryRaw<{ id: string; client_id: string; client_name: string; created_at: Date; last_used_at: Date | null }[]>`
    SELECT id::text AS id, client_id, client_name, created_at, last_used_at FROM oauth_grants
    WHERE user_id = ${userId}::uuid AND revoked_at IS NULL AND expires_at > now()
    ORDER BY created_at, id`;
  return rows.map((r) => ({
    id: r.id, name: r.client_name, host: new URL(r.client_id).host, createdAt: r.created_at, lastUsedAt: r.last_used_at,
  }));
}

export async function removeConnection(deps: Deps, userId: string, id: string): Promise<void> {
  const count = await deps.prisma.$executeRaw`
    UPDATE oauth_grants SET revoked_at = now() WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND revoked_at IS NULL`;
  if (count !== 1) throw new HttpError(404, "NOT_FOUND", "Connected app not found");
}
