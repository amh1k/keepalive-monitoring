import { Prisma } from "../../generated/prisma/client.js";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { monitorType } from "../monitors/service.js";
import { among, sees, type Visible } from "../monitors/visible.js";
import type { NewDeploy } from "./schemas.js";

/** At most this many deploys in one list, the newest. */
const LIST_LIMIT = 500;

type DeployRow = {
  id: string; service: string; version: string; commit_sha: string | null; url: string | null; source: string; deployed_at: Date;
};
export type DeployView = {
  id: string; service: string; version: string; commit: string | null; url: string | null; source: string; deployedAt: Date;
};

const COLUMNS = Prisma.sql`d.id::text AS id, d.service, d.version, d.commit_sha, d.url, d.source::text AS source, d.deployed_at`;

const view = (r: DeployRow): DeployView => ({
  id: r.id, service: r.service, version: r.version, commit: r.commit_sha, url: r.url, source: r.source, deployedAt: r.deployed_at,
});

/**
 * Stores a deploy, unless the service's newest one has the same version and commit and is at most 10 minutes old
 * (D94): then that one is returned as it is. Only the newest counts, so a quick rollback from v2 to v1 is a deploy
 * of its own. `linkedMonitors` lets a CI log show that nothing watches the service.
 */
export async function recordDeploy(
  deps: Deps, userId: string, input: NewDeploy,
): Promise<{ deploy: DeployView; linkedMonitors: number; repeated: boolean }> {
  const commit = input.commit ?? null;
  return deps.prisma.$transaction(async (tx) => {
    // Its own statement: the next one's snapshot must be newer than the commit it waited for.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}::text || ':' || ${input.service}::text, 0))`;
    const [newest] = await tx.$queryRaw<DeployRow[]>`
      SELECT ${COLUMNS} FROM deploys d
      WHERE d.user_id = ${userId}::uuid AND d.service = ${input.service} AND d.deployed_at > now() - interval '10 minutes'
      ORDER BY d.deployed_at DESC, d.id DESC LIMIT 1`;
    const earlier = newest?.version === input.version && newest.commit_sha === commit ? newest : undefined;
    const row = earlier ?? (await tx.$queryRaw<DeployRow[]>`
      INSERT INTO deploys AS d (user_id, service, version, commit_sha, url)
      VALUES (${userId}::uuid, ${input.service}, ${input.version}, ${commit}::text, ${input.url ?? null}::text)
      RETURNING ${COLUMNS}`)[0]!;
    const [linked] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM monitor_deploy_links l JOIN monitors m ON m.id = l.monitor_id
      WHERE m.user_id = ${userId}::uuid AND m.deleted_at IS NULL AND l.service = ${input.service}`;
    return { deploy: view(row), linkedMonitors: linked!.n, repeated: earlier !== undefined };
  });
}

/** The user's deploys of services linked to `monitors`, or to one of them, newest first. */
export async function listDeploys(
  deps: Deps, userId: string, q: { monitors: Visible; hours: number; monitorId?: string | undefined },
): Promise<DeployView[]> {
  const { monitors, hours, monitorId } = q;
  if (monitorId !== undefined && (!sees(monitors, monitorId) || (await monitorType(deps, userId, monitorId)) === undefined)) {
    throw new HttpError(404, "NOT_FOUND", "Monitor not found");
  }
  const one = monitorId === undefined ? Prisma.empty : Prisma.sql`AND m.id = ${monitorId}::uuid`;
  const rows = await deps.prisma.$queryRaw<DeployRow[]>`
    SELECT ${COLUMNS} FROM deploys d
    WHERE d.user_id = ${userId}::uuid AND d.deployed_at > now() - make_interval(hours => ${hours}::int)
      AND d.service IN (SELECT l.service FROM monitor_deploy_links l JOIN monitors m ON m.id = l.monitor_id
                        WHERE m.user_id = ${userId}::uuid AND m.deleted_at IS NULL ${among(monitors, Prisma.sql`m.id`)} ${one})
    ORDER BY d.deployed_at DESC, d.id DESC
    LIMIT ${LIST_LIMIT}`;
  return rows.map(view);
}
