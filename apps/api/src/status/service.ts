import { Prisma } from "../../generated/prisma/client.js";
import type { Deps } from "../app.js";
import { isUniqueViolation } from "../lib/db.js";
import { HttpError, someErrorInChain } from "../lib/errors.js";
import { freedSlugKey } from "../lib/rediskeys.js";
import { pageMemory } from "./public.js";
import type { CreatePage, PutPageMonitors, UpdatePage } from "./schemas.js";

export const PAGE_LIMIT = 2;
/** How long a deleted or renamed page's address stays reserved for its former owner. */
export const FREED_SLUG_TTL_S = 30 * 24 * 3600;

export type StatusPageView = {
  id: string; slug: string; title: string; published: boolean; url: string | null; updatedAt: string;
  monitors: { monitorId: string; displayName: string; position: number }[];
};

type User = { id: string; isGuest: boolean };
type Tx = Parameters<Parameters<Deps["prisma"]["$transaction"]>[0]>[0];

const notFound = () => new HttpError(404, "NOT_FOUND", "Status page not found");
export const guestNotAllowed = () => new HttpError(403, "GUEST_NOT_ALLOWED", "Create an account to make a status page");
// One answer for "in use" and "recently freed", so it doesn't say which.
const slugTaken = () => new HttpError(409, "SLUG_TAKEN", "This address is already taken");

async function loadViews(deps: Deps, db: Pick<Tx, "$queryRaw">, userId: string, id?: string): Promise<StatusPageView[]> {
  const one = id ? Prisma.sql`AND p.id = ${id}::uuid` : Prisma.empty;
  const rows = await db.$queryRaw<
    { id: string; slug: string; title: string; published: boolean; updated_at: Date; monitors: { monitorId: string; displayName: string }[] }[]
  >`
    SELECT p.id, p.slug, p.title, p.published, p.updated_at,
           (SELECT coalesce(jsonb_agg(jsonb_build_object('monitorId', pm.monitor_id, 'displayName', pm.display_name)
                                      ORDER BY pm.position), '[]'::jsonb)
            FROM status_page_monitors pm
            JOIN monitors m ON m.id = pm.monitor_id AND m.user_id = pm.user_id AND m.deleted_at IS NULL
            WHERE pm.status_page_id = p.id AND pm.user_id = p.user_id) AS monitors
    FROM status_pages p
    WHERE p.user_id = ${userId}::uuid ${one}
    ORDER BY p.created_at, p.id`;
  return rows.map((r) => ({
    id: r.id, slug: r.slug, title: r.title, published: r.published,
    url: deps.config.statusUrl ? `${deps.config.statusUrl}/${r.slug}` : null,
    updatedAt: r.updated_at.toISOString(),
    // Counted here: a soft-deleted monitor keeps its row and would leave a gap.
    monitors: r.monitors.map((m, position) => ({ monitorId: m.monitorId, displayName: m.displayName, position })),
  }));
}

async function loadView(deps: Deps, db: Pick<Tx, "$queryRaw">, userId: string, id: string): Promise<StatusPageView> {
  const [view] = await loadViews(deps, db, userId, id);
  if (!view) throw notFound();
  return view;
}

/** Locks the page until the transaction ends, so its slug and its list can't change underneath. */
async function lockPage(tx: Tx, userId: string, id: string): Promise<{ slug: string }> {
  const rows = await tx.$queryRaw<{ slug: string }[]>`
    SELECT slug FROM status_pages WHERE id = ${id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
  if (!rows[0]) throw notFound();
  return rows[0];
}

/** Without Redis the reservations can't be read or written, so the change is refused. */
async function withRedis<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch {
    throw new HttpError(503, "UNAVAILABLE", "Try again in a moment");
  }
}

/**
 * Reserves a slug for its former owner. Call it before the commit that frees the slug: a crash in between
 * leaves a reservation for a page that still exists, which harms nobody.
 */
const reserveFreed = (deps: Deps, slug: string, userId: string) =>
  withRedis(() => deps.redis.set(freedSlugKey(slug), userId, "EX", FREED_SLUG_TTL_S));

/**
 * Refuses a slug that is reserved for someone else. Call it after the row has the slug and before the commit:
 * the unique index has then waited for the former owner's commit, so the reservation is already visible.
 */
async function assertNotReserved(deps: Deps, slug: string, userId: string): Promise<void> {
  const former = await withRedis(() => deps.redis.get(freedSlugKey(slug)));
  if (former !== null && former !== userId) throw slugTaken();
}

/** Two pages exchanging their slugs at the same moment end in a deadlock: for the one that lost, the slug was in use. */
const isDeadlock = (err: unknown) =>
  someErrorInChain(err, (e) => e.code === "P2034" || e.code === "40P01" || e.originalCode === "40P01");

async function claimingSlug<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isUniqueViolation(err) || isDeadlock(err)) throw slugTaken();
    throw err;
  }
}

/**
 * Runs a change and then drops the slugs it touched from the public page's memory: after the commit, or a
 * visitor in between would store the old page again, and also after an error, because a commit whose answer
 * got lost looks like one.
 */
async function changingPage<T>(deps: Deps, run: (touches: (slug: string) => void) => Promise<T>): Promise<T> {
  const slugs = new Set<string>();
  try {
    return await run((slug) => void slugs.add(slug));
  } finally {
    for (const slug of slugs) pageMemory(deps).forget(slug);
  }
}

export const listPages = (deps: Deps, userId: string): Promise<StatusPageView[]> => loadViews(deps, deps.prisma, userId);

export const getPage = (deps: Deps, userId: string, id: string): Promise<StatusPageView> =>
  loadView(deps, deps.prisma, userId, id);

export async function createPage(deps: Deps, user: User, input: CreatePage): Promise<StatusPageView> {
  if (user.isGuest) throw guestNotAllowed();
  return claimingSlug(() => deps.prisma.$transaction(async (tx) => {
    // Serialises creates per user, so parallel requests can't overshoot the limit.
    const users = await tx.$queryRaw<{ is_guest: boolean }[]>`
      SELECT is_guest FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
    if (!users[0]) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
    if (users[0].is_guest) throw guestNotAllowed();
    const n = await tx.status_pages.count({ where: { user_id: user.id } });
    if (n >= PAGE_LIMIT) {
      throw new HttpError(409, "STATUS_PAGE_LIMIT", `An account can have at most ${PAGE_LIMIT} status pages`);
    }
    const { id } = await tx.status_pages.create({
      data: { user_id: user.id, slug: input.slug, title: input.title },
      select: { id: true },
    });
    await assertNotReserved(deps, input.slug, user.id);
    return loadView(deps, tx, user.id, id);
  }));
}

export async function updatePage(deps: Deps, userId: string, id: string, patch: UpdatePage): Promise<StatusPageView> {
  return changingPage(deps, (touches) => claimingSlug(() => deps.prisma.$transaction(async (tx) => {
    const cur = await lockPage(tx, userId, id);
    touches(cur.slug);
    if (patch.slug !== undefined) touches(patch.slug);
    if (patch.published && !deps.config.statusUrl) {
      throw new HttpError(409, "STATUS_NOT_CONFIGURED", "Status pages can't be published on this server yet");
    }
    const data = {
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.slug !== undefined && { slug: patch.slug }),
      ...(patch.published !== undefined && { published: patch.published }),
    };
    if (Object.keys(data).length > 0) {
      const { count } = await tx.status_pages.updateMany({ where: { id, user_id: userId }, data });
      if (count !== 1) throw notFound();
    }
    if (patch.slug !== undefined && patch.slug !== cur.slug) {
      await assertNotReserved(deps, patch.slug, userId);
      await reserveFreed(deps, cur.slug, userId);
    }
    return loadView(deps, tx, userId, id);
  })));
}

export async function deletePage(deps: Deps, userId: string, id: string): Promise<void> {
  await changingPage(deps, (touches) => deps.prisma.$transaction(async (tx) => {
    const { slug } = await lockPage(tx, userId, id);
    touches(slug);
    await reserveFreed(deps, slug, userId);
    // Its monitor rows cascade.
    await tx.status_pages.deleteMany({ where: { id, user_id: userId } });
  }));
}

/** Replaces the whole ordered list; the order of the request is the order of the page. */
export async function replaceMonitors(
  deps: Deps, userId: string, id: string, items: PutPageMonitors["monitors"],
): Promise<StatusPageView> {
  return changingPage(deps, (touches) => deps.prisma.$transaction(async (tx) => {
    touches((await lockPage(tx, userId, id)).slug);
    const owned = await tx.monitors.findMany({
      where: { id: { in: items.map((m) => m.monitorId) }, user_id: userId, deleted_at: null },
      select: { id: true, is_demo: true },
    });
    if (owned.length !== items.length) throw new HttpError(404, "NOT_FOUND", "Monitor not found");
    if (owned.some((m) => m.is_demo)) {
      throw new HttpError(403, "DEMO_MONITOR_READONLY", "Demo monitors can't be added to a status page");
    }
    const names = await publicNames(tx, userId, id, items);
    // The old rows go first, so no position is used twice.
    await tx.status_page_monitors.deleteMany({ where: { status_page_id: id, user_id: userId } });
    if (items.length) {
      await tx.status_page_monitors.createMany({
        data: items.map((m, position) => ({
          status_page_id: id, monitor_id: m.monitorId, user_id: userId, display_name: names[position]!, position,
        })),
      });
    }
    // The list is part of the page: updatedAt moves with it.
    await tx.$executeRaw`UPDATE status_pages SET updated_at = now() WHERE id = ${id}::uuid AND user_id = ${userId}::uuid`;
    return loadView(deps, tx, userId, id);
  }));
}

/** The given name, else the one it has on this page, else the next free "Service N": never the monitor's own, which may be private. */
async function publicNames(tx: Tx, userId: string, pageId: string, items: PutPageMonitors["monitors"]): Promise<string[]> {
  const rows = await tx.status_page_monitors.findMany({
    where: { status_page_id: pageId, user_id: userId },
    select: { monitor_id: true, display_name: true },
  });
  const current = new Map(rows.map((r) => [r.monitor_id, r.display_name]));
  const known = items.map((m) => m.displayName ?? current.get(m.monitorId));
  const used = new Set(known);
  let n = 1;
  return known.map((name) => {
    if (name !== undefined) return name;
    while (used.has(`Service ${n}`)) n++;
    return `Service ${n++}`;
  });
}
