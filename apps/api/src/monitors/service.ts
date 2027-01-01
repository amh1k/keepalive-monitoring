import { Prisma } from "../../generated/prisma/client.js";
import type { Deps } from "../app.js";
import { MonitorEvent_Op } from "../gen/keepalive/v1/events_pb.js";
import type { Patch } from "../changes/settings.js";
import type { Before, CreateWork, Marks, UpdateWork } from "../changes/work.js";
import { isDenied } from "../lib/denylist.js";
import { HttpError } from "../lib/errors.js";
import { targetDayKey } from "../lib/rediskeys.js";
import { AAD_MONITOR_HEADERS, encrypt } from "../lib/secrets.js";
import {
  assertPublicHost, assertPublicMonitorUrl, formatHostPort, type HostPort, parseHostPort, REFUSED_PORTS, UnsafeMonitorUrlError, urlHostPort,
  validateMonitorUrl,
} from "../lib/ssrf.js";
import { publishMonitorEvent } from "./events.js";
import { changeSchedule, newPingToken, pingBase, rearm } from "./heartbeats.js";
import type { CreateHeartbeat, CreateHttpMonitor, CreatePortMonitor, UpdateHeartbeat, UpdateMonitor } from "./schemas.js";
import { among, type Visible } from "./visible.js";
import { decryptHeaders, type HeartbeatRow, monitorView, type MonitorRow, stateView, type StateRow, type TlsView } from "./views.js";

export const MEMBER_LIMIT = 20;
export const GUEST_LIMIT = 3;
/** Cron job monitors, inside the totals above. */
export const MEMBER_HEARTBEAT_LIMIT = 10;
export const GUEST_HEARTBEAT_LIMIT = 1;
export const GUEST_MIN_INTERVAL_S = 60;
/** New host:port pairs a user may point monitors of any type at in one UTC day: more would be a port scan. */
export const NEW_TARGETS_PER_DAY = 50;

type User = { id: string; isGuest: boolean };

const notFound = () => new HttpError(404, "NOT_FOUND", "Monitor not found");
const invalid = (message: string, path: string) =>
  new HttpError(400, "VALIDATION_FAILED", message, [{ path: [path], message }]);

const isPortType = (type: string) => type === "TCP" || type === "TLS";

/** The host and port a monitor connects to. Every check of a target uses this, whatever the type. */
const targetHostPort = (type: string, target: string): HostPort => (isPortType(type) ? parseHostPort(target) : urlHostPort(target));

/** TCP and TLS targets need KA_PORT_CHECKS=on (D105) and an account. The row decides, not the token. */
async function assertPortChecks(deps: Deps, userId: string): Promise<void> {
  if (!deps.config.portChecks) throw new HttpError(403, "TYPE_NOT_AVAILABLE", "Port and certificate monitors are not available");
  const [u] = await deps.prisma.$queryRaw<{ is_guest: boolean }[]>`SELECT is_guest FROM users WHERE id = ${userId}::uuid`;
  if (!u) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
  if (u.is_guest) throw new HttpError(403, "GUEST_NOT_ALLOWED", "Create an account to monitor a port or a certificate");
}

/** Refuses a target we must not connect to, and returns its host:port. Without `dns` only what the text itself says is checked. */
async function assertTarget(deps: Deps, type: string, target: string, dns = true): Promise<string> {
  try {
    const at = targetHostPort(type, target);
    // Before the DNS lookup (D34).
    if (isDenied(at.host, deps.config.targetDenylist)) {
      throw new HttpError(400, "TARGET_DENIED", "This host has asked not to be monitored");
    }
    if (REFUSED_PORTS.has(at.port)) throw new HttpError(400, "PORT_NOT_ALLOWED", `Port ${at.port} can't be monitored`);
    if (!dns) validateMonitorUrl(`http://${formatHostPort(at)}/`, deps.config.ssrfAllow);
    else if (isPortType(type)) await assertPublicHost(at.host, deps.config.ssrfAllow);
    else await assertPublicMonitorUrl(target, deps.config.ssrfAllow);
    return formatHostPort(at);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (e instanceof UnsafeMonitorUrlError) {
      throw new HttpError(400, "UNSAFE_TARGET", isPortType(type) ? "The target must resolve to a public host" : e.message);
    }
    // DNS failures (ENOTFOUND and friends): the target can't be checked, so refuse it.
    throw new HttpError(400, "UNSAFE_TARGET", "The target's host could not be resolved");
  }
}

// One step, so parallel requests can't pass the limit and a refused pair is never in the set.
const COUNT_TARGET = `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then return 1 end
if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('SADD', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], 172800)
return 1`;

/**
 * Counts a checked host:port against the user's day, unless one of their monitors already uses it. Without Redis
 * a TCP or TLS target is refused and an HTTP one passes uncounted.
 */
async function countTarget(
  deps: Deps, db: Pick<Prisma.TransactionClient, "$queryRaw">, userId: string, type: string, pair: string,
): Promise<void> {
  const rows = await db.$queryRaw<{ type: string; target: string }[]>`
    SELECT type::text AS type, target FROM monitors
    WHERE user_id = ${userId}::uuid AND deleted_at IS NULL AND target IS NOT NULL`;
  const used = rows.some((r) => {
    try {
      return formatHostPort(targetHostPort(r.type, r.target)) === pair;
    } catch {
      return false;
    }
  });
  if (used) return;
  let counted: unknown;
  try {
    counted = await deps.redis.eval(COUNT_TARGET, 1, targetDayKey(userId, new Date()), pair, NEW_TARGETS_PER_DAY);
  } catch (err) {
    deps.log.warn("new target not counted", { type, err: String(err) });
    if (isPortType(type)) throw new HttpError(503, "TRY_LATER", "This target can't be checked right now, try again shortly");
    return;
  }
  if (counted !== 1) {
    throw new HttpError(429, "TARGET_DAILY_LIMIT",
      `An account can add at most ${NEW_TARGETS_PER_DAY} new hosts and ports a day. The count starts again at 00:00 UTC`);
  }
}

async function enabledRegions(deps: Deps): Promise<string[]> {
  const rows = await deps.prisma.regions.findMany({ where: { enabled: true }, select: { code: true }, orderBy: { code: "asc" } });
  return rows.map((r) => r.code);
}

function encryptHeaders(deps: Deps, headers: Record<string, string>) {
  if (Object.keys(headers).length === 0) return { headers_enc: null, enc_key_id: null };
  const { keyId, data } = encrypt(deps.config.encKeys, Buffer.from(JSON.stringify(headers), "utf8"), AAD_MONITOR_HEADERS);
  return { headers_enc: new Uint8Array(data), enc_key_id: keyId };
}

type Merged = {
  type: string; method: string; body: string | null; keyword: string | null; keywordMode: string | null;
  intervalS: number; regions: string[]; quorum: number | null;
};

/** Rules for the merged row that need no query. */
function checkMerged(user: User, m: Merged): void {
  if (user.isGuest && m.intervalS < GUEST_MIN_INTERVAL_S) {
    throw invalid(`Guest monitors run at most every ${GUEST_MIN_INTERVAL_S} s`, "intervalS");
  }
  if (m.body != null && m.method !== "POST") throw invalid("A body is only allowed with POST", "body");
  if (m.type === "HTTP" && (m.keyword != null || m.keywordMode != null)) {
    throw invalid("keyword is only allowed for KEYWORD monitors", "keyword");
  }
  if (m.type === "KEYWORD" && (m.keyword == null || m.keywordMode == null)) {
    throw invalid("KEYWORD monitors need keyword and keywordMode", "keyword");
  }
}

function checkQuorum(m: Merged): void {
  if (m.quorum != null && m.quorum > m.regions.length) {
    throw invalid("quorum is at most the number of regions", "quorum");
  }
}

/** Rules that need the merged row, the user or the regions table. */
async function checkRules(deps: Deps, user: User, m: Merged): Promise<void> {
  checkMerged(user, m);
  const enabled = new Set(await enabledRegions(deps));
  const unknown = m.regions.filter((r) => !enabled.has(r));
  if (unknown.length) throw invalid(`Unknown or disabled regions: ${unknown.join(", ")}`, "regions");
  checkQuorum(m);
}

/** The row as it is after a request. */
const merge = (cur: MonitorRow, patch: UpdateMonitor): Merged => ({
  type: cur.type,
  method: patch.method ?? cur.method,
  body: patch.body !== undefined ? patch.body : cur.body,
  keyword: patch.keyword !== undefined ? patch.keyword : cur.keyword,
  keywordMode: patch.keywordMode !== undefined ? patch.keywordMode : cur.keyword_mode,
  intervalS: patch.intervalS ?? cur.interval_s,
  regions: patch.regions ?? cur.regions,
  quorum: patch.quorum !== undefined ? patch.quorum : cur.quorum,
});

export const MONITOR_COLUMNS = {
  id: true, type: true, name: true, target: true, method: true, headers_enc: true, enc_key_id: true, body: true,
  expect_status: true, keyword: true, keyword_mode: true, follow_redirects: true, max_latency_ms: true,
  timeout_ms: true, interval_s: true, regions: true, quorum: true, failure_threshold: true,
  recovery_threshold: true, tls_warn_days: true, tags: true, config_version: true, paused_at: true, created_at: true, updated_at: true,
} as const;

const HEARTBEAT_COLUMNS = {
  period_s: true, cron_expr: true, timezone: true, grace_s: true, token_prefix: true, last_ping_at: true, last_ping_ok: true,
  last_run_ms: true, last_start_at: true, next_due_at: true, schedule_error: true,
} as const;

async function loadHeartbeat(deps: Deps, m: MonitorRow): Promise<HeartbeatRow | null> {
  if (m.type !== "HEARTBEAT") return null;
  return deps.prisma.heartbeats.findUnique({ where: { monitor_id: m.id }, select: HEARTBEAT_COLUMNS });
}

/** The services linked to a monitor the caller has checked to be the user's. */
export async function loadServices(deps: Deps, monitorId: string): Promise<string[]> {
  const rows = await deps.prisma.monitor_deploy_links.findMany({ where: { monitor_id: monitorId }, select: { service: true } });
  return rows.map((r) => r.service).sort();
}

const linkServices = (tx: Prisma.TransactionClient, monitorId: string, services: string[]) =>
  tx.monitor_deploy_links.createMany({ data: services.map((service) => ({ monitor_id: monitorId, service })) });

/**
 * Replaces a monitor's services. The lock keeps two changes from mixing their lists. The monitor's row is not
 * written: configVersion is for the scheduler, which doesn't know services.
 */
async function replaceServices(tx: Prisma.TransactionClient, userId: string, id: string, services: string[]): Promise<void> {
  const mine = await tx.$queryRaw<unknown[]>`
    SELECT 1 AS mine FROM monitors
    WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL FOR NO KEY UPDATE`;
  if (mine.length !== 1) throw notFound();
  await tx.monitor_deploy_links.deleteMany({ where: { monitor_id: id } });
  await linkServices(tx, id, services);
}

async function loadOwned(deps: Deps, userId: string, id: string): Promise<MonitorRow> {
  const row = await deps.prisma.monitors.findFirst({
    where: { id, user_id: userId, deleted_at: null },
    select: MONITOR_COLUMNS,
  });
  if (!row) throw notFound();
  return row as MonitorRow;
}

/**
 * The rows a connected app's change starts from, locked until the transaction ends. NO KEY: the evaluator holds
 * key-share locks on a monitor while it asks for one on its user.
 */
async function lockBefore(tx: Prisma.TransactionClient, userId: string, id: string): Promise<Before> {
  // The next statements read what was committed while this one waited.
  await tx.$queryRaw`
    SELECT 1 AS x FROM monitors WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL FOR NO KEY UPDATE`;
  const monitor = await tx.monitors.findFirst({
    where: { id, user_id: userId, deleted_at: null }, select: { ...MONITOR_COLUMNS, set_by_app: true },
  });
  if (!monitor) throw notFound();
  await tx.$queryRaw`SELECT 1 AS x FROM heartbeats WHERE monitor_id = ${id}::uuid FOR NO KEY UPDATE`;
  const heartbeat = await tx.heartbeats.findUnique({
    where: { monitor_id: id }, select: { period_s: true, cron_expr: true, timezone: true, grace_s: true, set_by_app: true },
  });
  return { monitor, heartbeat } as Before;
}

/** For set_by_app in a statement: null keeps the marks. */
const marksJson = (marks: { monitor: Marks } | null | undefined): string | null => (marks ? JSON.stringify(marks.monitor) : null);

async function loadState(deps: Deps, m: MonitorRow) {
  const s = await deps.prisma.monitor_state.findUnique({
    where: { monitor_id: m.id },
    select: { verdict: true, verdict_since: true, region_status: true, tls_not_after: true, tls_issuer: true },
  });
  return { state: stateView(s as StateRow | null), tls: await tlsView(deps, m, s) };
}

/**
 * The stored certificate, or null. It outlives a change of the target, and only the evaluator may clear it,
 * so it counts once a check after the monitor's last change has seen it. Never for http:// URLs. Two days
 * back at most: without a match (a new target that has no certificate) the query would read the whole history.
 */
async function tlsView(
  deps: Deps, m: MonitorRow, s: { tls_not_after: Date | null; tls_issuer: string | null } | null,
): Promise<TlsView | null> {
  // A TLS target is host:port, and "http:443" is a host called http.
  if (!s?.tls_not_after || (m.type !== "TLS" && /^http:/i.test(m.target ?? ""))) return null;
  const seen = await deps.prisma.$queryRaw<unknown[]>`
    SELECT 1 AS seen FROM check_results
    WHERE monitor_id = ${m.id}::uuid AND tls_not_after = ${s.tls_not_after.toISOString()}::timestamptz
      AND scheduled_at > greatest(${m.updated_at.toISOString()}::timestamptz, now() - interval '2 days')
    ORDER BY scheduled_at DESC LIMIT 1`;
  return seen.length ? { notAfter: s.tls_not_after.toISOString(), issuer: s.tls_issuer } : null;
}

/** DATABASE 5.6, dashboard query (plus type, target and paused_at for the list). */
export async function listMonitors(deps: Deps, userId: string, monitors: Visible) {
  const rows = await deps.prisma.$queryRaw<
    (StateRow & { id: string; name: string; type: string; target: string | null; paused_at: Date | null })[]
  >`
    SELECT m.id, m.name, m.type::text AS type, m.target, m.paused_at,
           s.verdict::text AS verdict, s.verdict_since, s.region_status
    FROM monitors m
    LEFT JOIN monitor_state s ON s.monitor_id = m.id
    WHERE m.user_id = ${userId}::uuid AND m.deleted_at IS NULL ${among(monitors, Prisma.sql`m.id`)}
    ORDER BY m.created_at, m.id`;
  return rows.map((r) => ({
    id: r.id, name: r.name, type: r.type, target: r.target, pausedAt: r.paused_at, state: stateView(r),
  }));
}

export type UserTexts = {
  name: string | null; nameSetByApp: boolean; target: string | null; targetSetByApp: boolean;
  keyword: string | null; keywordSetByApp: boolean; found: boolean;
};

/**
 * The texts of each monitor that the user typed on the website. One that a connected app wrote last is null. One
 * statement, so that a text and its mark belong together. `found`: `find` is in the name or in the address, whoever
 * wrote them. An address counts up to its query string: otherwise a caller could guess the key in it, letter by letter.
 */
export async function userTexts(deps: Deps, userId: string, find: string | null = null): Promise<Map<string, UserTexts>> {
  const rows = await deps.prisma.$queryRaw<(UserTexts & { id: string })[]>`
    SELECT id::text AS id,
           CASE WHEN by_name THEN NULL ELSE name END AS name, by_name AS "nameSetByApp",
           CASE WHEN by_target THEN NULL ELSE target END AS target, by_target AS "targetSetByApp",
           CASE WHEN by_keyword THEN NULL ELSE keyword END AS keyword, by_keyword AS "keywordSetByApp",
           (${find}::text IS NULL OR position(lower(${find}::text) IN lower(name)) > 0
             OR coalesce(position(lower(${find}::text) IN lower(substring(target FROM '^[^?#]*'))) > 0, false)) AS found
    FROM (SELECT id, name, target, keyword, (set_by_app -> 'name') IS NOT NULL AS by_name,
                 (set_by_app -> 'target') IS NOT NULL AS by_target, (set_by_app -> 'keyword') IS NOT NULL AS by_keyword
          FROM monitors WHERE user_id = ${userId}::uuid AND deleted_at IS NULL) m`;
  return new Map(rows.map(({ id, ...t }) => [id, t]));
}

/**
 * Locks the user's row and checks the limits: paused monitors count, deleted and demo ones don't. The lock
 * serialises creates per user, so parallel requests can't overshoot. NO KEY, for the evaluator: see lockBefore.
 */
async function assertRoom(deps: Deps, tx: Prisma.TransactionClient, userId: string, heartbeat: boolean): Promise<void> {
  const users = await tx.$queryRaw<{ is_guest: boolean }[]>`
    SELECT is_guest FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
  const u = users[0];
  if (!u) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
  const limit = u.is_guest ? GUEST_LIMIT : MEMBER_LIMIT;
  const [counts] = await tx.$queryRaw<{ mine: number; heartbeats: number; total: number }[]>`
    SELECT count(*) FILTER (WHERE user_id = ${userId}::uuid)::int AS mine,
           count(*) FILTER (WHERE user_id = ${userId}::uuid AND type = 'HEARTBEAT')::int AS heartbeats,
           count(*)::int AS total
    FROM monitors WHERE deleted_at IS NULL AND NOT is_demo`;
  if (counts!.mine >= limit) {
    throw new HttpError(409, "LIMIT_REACHED", `An account can have at most ${limit} monitors`);
  }
  if (heartbeat && counts!.heartbeats >= (u.is_guest ? GUEST_HEARTBEAT_LIMIT : MEMBER_HEARTBEAT_LIMIT)) {
    throw new HttpError(409, "LIMIT_REACHED", u.is_guest
      ? `A guest can have at most ${GUEST_HEARTBEAT_LIMIT} cron job monitor`
      : `An account can have at most ${MEMBER_HEARTBEAT_LIMIT} cron job monitors`);
  }
  if (counts!.total >= deps.config.maxMonitorsTotal) {
    throw new HttpError(409, "LIMIT_REACHED", "Keepalive has reached its monitor capacity");
  }
}

/** The columns only an HTTP or KEYWORD monitor sets; the others keep the defaults. */
function httpColumns(deps: Deps, input: CreateHttpMonitor) {
  return {
    method: input.method,
    ...encryptHeaders(deps, input.headers),
    body: input.body,
    expect_status: input.expectStatus,
    keyword: input.keyword,
    keyword_mode: input.keywordMode,
    follow_redirects: input.followRedirects,
    max_latency_ms: input.maxLatencyMs,
  };
}

export async function createMonitor(deps: Deps, user: User, input: CreateHttpMonitor | CreatePortMonitor, work?: CreateWork) {
  const http = input.type === "HTTP" || input.type === "KEYWORD" ? input : null;
  if (!http) await assertPortChecks(deps, user.id);
  const regions = input.regions ?? (await enabledRegions(deps));
  await checkRules(deps, user, { method: "GET", body: null, keyword: null, keywordMode: null, ...input, regions });
  const pair = await assertTarget(deps, input.type, input.target);
  const columns = http && httpColumns(deps, http);

  const row = await deps.prisma.$transaction(async (tx) => {
    await work?.begin(tx);
    await assertRoom(deps, tx, user.id, false);
    // After the monitor limit: a create that stops there checks nothing, so it doesn't use up the day.
    await countTarget(deps, tx, user.id, input.type, pair);
    const row = await tx.monitors.create({
      data: {
        user_id: user.id,
        type: input.type,
        name: input.name,
        target: input.target,
        ...columns,
        timeout_ms: input.timeoutMs,
        interval_s: input.intervalS,
        regions,
        quorum: input.quorum,
        failure_threshold: input.failureThreshold,
        recovery_threshold: input.recoveryThreshold,
        ...("tlsWarnDays" in input && { tls_warn_days: input.tlsWarnDays }),
        tags: input.tags,
      },
      select: MONITOR_COLUMNS,
    });
    await linkServices(tx, row.id, input.services);
    if (work) {
      const marks = await work.created(tx, row as MonitorRow);
      await tx.$executeRaw`UPDATE monitors SET set_by_app = ${JSON.stringify(marks)}::jsonb WHERE id = ${row.id}::uuid`;
    }
    return row;
  }, work?.options);
  await publishMonitorEvent(deps, row.id, MonitorEvent_Op.CREATED);
  // The same shape as getMonitor: a new monitor has no state and no results yet.
  return {
    ...monitorView(deps.config.encKeys, row as MonitorRow, null, [...input.services].sort()), state: null, tls: null, latest: [],
  };
}

/** A cron job monitor and its ping URL, which only this answer and a rotation carry. */
export async function createHeartbeat(deps: Deps, user: User, input: CreateHeartbeat) {
  const base = pingBase(deps);
  const { token, hash, prefix } = newPingToken();
  const { row, hb } = await deps.prisma.$transaction(async (tx) => {
    await assertRoom(deps, tx, user.id, true);
    const row = await tx.monitors.create({
      data: {
        user_id: user.id, type: "HEARTBEAT", name: input.name, target: null, regions: [], quorum: null,
        failure_threshold: 1, recovery_threshold: 1,
      },
      select: MONITOR_COLUMNS,
    });
    const hb = await tx.heartbeats.create({
      data: {
        monitor_id: row.id, token_hash: hash, token_prefix: prefix, grace_s: input.graceS,
        ...(input.cronExpr !== undefined ? { cron_expr: input.cronExpr, timezone: input.timezone! } : { period_s: input.periodS! }),
      },
      select: HEARTBEAT_COLUMNS,
    });
    await linkServices(tx, row.id, input.services);
    return { row, hb };
  });
  await publishMonitorEvent(deps, row.id, MonitorEvent_Op.CREATED);
  return {
    monitor: { ...monitorView(deps.config.encKeys, row as MonitorRow, hb, [...input.services].sort()), state: null, tls: null, latest: [] },
    pingUrl: base + token,
  };
}

/** The config, its state, and the newest result per region from the last 24 h (the phase waterfall). */
export async function getMonitor(deps: Deps, userId: string, id: string) {
  const row = await loadOwned(deps, userId, id);
  const [{ state, tls }, hb, services, latest] = await Promise.all([
    loadState(deps, row),
    loadHeartbeat(deps, row),
    loadServices(deps, id),
    deps.prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT DISTINCT ON (region)
             region, scheduled_at, started_at, received_at, source::text AS source, ok, status_code, error_class,
             error_detail, dns_ms, connect_ms, tls_ms, ttfb_ms, total_ms, host(resolved_ip) AS resolved_ip,
             tls_not_after, late, is_anomaly, is_cold_start
      FROM check_results
      WHERE monitor_id = ${id}::uuid AND scheduled_at > now() - INTERVAL '24 hours'
      ORDER BY region, scheduled_at DESC`,
  ]);
  return {
    ...monitorView(deps.config.encKeys, row, hb, services),
    state,
    tls,
    latest: latest.map((r) => ({
      region: r.region, scheduledAt: r.scheduled_at, startedAt: r.started_at, receivedAt: r.received_at,
      source: r.source, ok: r.ok, statusCode: r.status_code, errorClass: r.error_class, errorDetail: r.error_detail,
      dnsMs: r.dns_ms, connectMs: r.connect_ms, tlsMs: r.tls_ms, ttfbMs: r.ttfb_ms, totalMs: r.total_ms,
      resolvedIp: r.resolved_ip, tlsNotAfter: r.tls_not_after, late: r.late, isAnomaly: r.is_anomaly,
      isColdStart: r.is_cold_start,
    })),
  };
}

/** Headers and bodies hold keys. Who adds them to a monitor whose address an app set must name the address too. */
async function assertOwnTarget(tx: Prisma.TransactionClient, id: string): Promise<void> {
  const m = await tx.monitors.findUniqueOrThrow({ where: { id }, select: { set_by_app: true } });
  if (!(m.set_by_app as Record<string, string>).target) return;
  throw new HttpError(409, "TARGET_SET_BY_APP",
    "A connected app changed this monitor's address. Send the address together with the headers or the body");
}

export async function updateMonitor(deps: Deps, user: User, id: string, patch: UpdateMonitor, work?: UpdateWork) {
  await assertWritable(deps, user.id, id);
  const cur = await loadOwned(deps, user.id, id);
  work?.check(cur, patch as Patch);
  await checkRules(deps, user, merge(cur, patch));
  if (patch.target !== undefined && patch.target !== cur.target) {
    if (isPortType(cur.type)) await assertPortChecks(deps, user.id);
    const pair = await assertTarget(deps, cur.type, patch.target, work?.dns);
    // Undo isn't counted: an app could use up the day's targets, and the old address couldn't come back.
    if (work?.dns !== false) await countTarget(deps, deps.prisma, user.id, cur.type, pair);
  }

  const data = {
    ...(patch.name !== undefined && { name: patch.name }),
    ...(patch.target !== undefined && { target: patch.target }),
    ...(patch.method !== undefined && { method: patch.method }),
    ...(patch.body !== undefined && { body: patch.body }),
    ...(patch.headers !== undefined && encryptHeaders(deps, patch.headers)),
    ...(patch.expectStatus !== undefined && { expect_status: patch.expectStatus }),
    ...(patch.keyword !== undefined && { keyword: patch.keyword }),
    ...(patch.keywordMode !== undefined && { keyword_mode: patch.keywordMode }),
    ...(patch.timeoutMs !== undefined && { timeout_ms: patch.timeoutMs }),
    ...(patch.intervalS !== undefined && { interval_s: patch.intervalS }),
    ...(patch.regions !== undefined && { regions: patch.regions }),
    ...(patch.quorum !== undefined && { quorum: patch.quorum }),
    ...(patch.failureThreshold !== undefined && { failure_threshold: patch.failureThreshold }),
    ...(patch.recoveryThreshold !== undefined && { recovery_threshold: patch.recoveryThreshold }),
    ...(patch.followRedirects !== undefined && { follow_redirects: patch.followRedirects }),
    ...(patch.maxLatencyMs !== undefined && { max_latency_ms: patch.maxLatencyMs }),
    ...(patch.tlsWarnDays !== undefined && { tls_warn_days: patch.tlsWarnDays }),
    ...(patch.tags !== undefined && { tags: patch.tags }),
  };
  const configured = Object.keys(data).length > 0;
  const addsSecrets = (patch.headers !== undefined && Object.keys(patch.headers).length > 0) || patch.body != null;
  const { services } = patch;
  let written = configured;
  if (configured || services) {
    await deps.prisma.$transaction(async (tx) => {
      let marks: Awaited<ReturnType<UpdateWork["record"]>> | undefined;
      if (work) {
        await work.begin(tx);
        const before = await lockBefore(tx, user.id, id);
        // Again: the row may have changed since it was read above.
        work.check(before.monitor, patch as Patch);
        checkMerged(user, merge(before.monitor, patch));
        checkQuorum(merge(before.monitor, patch));
        marks = await work.record(tx, before, patch as Patch);
        written = marks !== null;
      }
      if (written) {
        const { count } = await tx.monitors.updateMany({
          where: { id, user_id: user.id, deleted_at: null }, data: { ...data, ...(marks && { set_by_app: marks.monitor }) },
        });
        if (count !== 1) throw notFound();
        // The row is locked by now, so an app's change is either seen here or comes after this one and is refused.
        if (!work && addsSecrets && patch.target === undefined) await assertOwnTarget(tx, id);
      }
      if (services) await replaceServices(tx, user.id, id, services);
    }, work?.options);
  }
  if (written) await publishMonitorEvent(deps, id, MonitorEvent_Op.UPDATED);
  return getMonitor(deps, user.id, id);
}

/** Which rules a PATCH follows. Undefined for a monitor that isn't the user's: updateMonitor answers 404. */
export async function monitorType(deps: Deps, userId: string, id: string): Promise<string | undefined> {
  const m = await deps.prisma.monitors.findFirst({ where: { id, user_id: userId, deleted_at: null }, select: { type: true } });
  return m?.type;
}

/** Only a schedule or grace that differs from the stored one re-arms. */
export async function updateHeartbeat(deps: Deps, userId: string, id: string, patch: UpdateHeartbeat, work?: UpdateWork) {
  const { services, ...config } = patch;
  const configured = Object.values(config).some((v) => v !== undefined);
  let written = configured;
  if (configured || services) {
    await deps.prisma.$transaction(async (tx) => {
      let marks: Awaited<ReturnType<UpdateWork["record"]>> | undefined;
      if (work) {
        await work.begin(tx);
        const before = await lockBefore(tx, userId, id);
        work.check(before.monitor, config);
        marks = await work.record(tx, before, config);
        written = marks !== null;
      }
      if (written) {
        // Written for a new schedule too: configVersion and updatedAt move with it.
        const count = await tx.$executeRaw`
          UPDATE monitors SET name = coalesce(${config.name ?? null}::text, name), tags = coalesce(${config.tags ?? null}::text[], tags),
                 set_by_app = coalesce(${marksJson(marks)}::jsonb, set_by_app)
          WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL`;
        if (count !== 1) throw notFound();
        await changeSchedule(tx, id, config, marks?.heartbeat);
      }
      if (services) await replaceServices(tx, userId, id, services);
    }, work?.options);
  }
  if (written) await publishMonitorEvent(deps, id, MonitorEvent_Op.UPDATED);
  return getMonitor(deps, userId, id);
}

export async function setPaused(deps: Deps, userId: string, id: string, paused: boolean, work?: UpdateWork) {
  await assertWritable(deps, userId, id);
  const written = await deps.prisma.$transaction(async (tx) => {
    await work?.begin(tx);
    const before = await lockBefore(tx, userId, id);
    const marks = work && (await work.record(tx, before, { paused }));
    if (marks === null) return false;
    // Resuming one that runs must not move its deadline or drop a ping that waits to be published.
    if (!paused && before.monitor.paused_at && before.monitor.type === "HEARTBEAT") await rearm(tx, id);
    await tx.$executeRaw`
      UPDATE monitors SET paused_at = CASE WHEN ${paused}::boolean THEN coalesce(paused_at, now()) END,
             set_by_app = coalesce(${marksJson(marks)}::jsonb, set_by_app)
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL`;
    return true;
  }, work?.options);
  if (written) await publishMonitorEvent(deps, id, paused ? MonitorEvent_Op.PAUSED : MonitorEvent_Op.UPDATED);
  return getMonitor(deps, userId, id);
}

export async function deleteMonitor(deps: Deps, userId: string, id: string): Promise<void> {
  await assertWritable(deps, userId, id);
  // Its incidents go with it (their events, outbox rows and deliveries cascade).
  const count = await deps.prisma.$transaction(async (tx) => {
    const n = await tx.$executeRaw`
      UPDATE monitors SET deleted_at = now()
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL AND NOT is_demo`;
    if (n === 1) await tx.$executeRaw`DELETE FROM incidents WHERE monitor_id = ${id}::uuid AND user_id = ${userId}::uuid`;
    return n;
  });
  if (count !== 1) throw notFound();
  await publishMonitorEvent(deps, id, MonitorEvent_Op.DELETED);
}

/** Demo monitors (D55) can be read but not changed. */
async function assertWritable(deps: Deps, userId: string, id: string): Promise<void> {
  const m = await deps.prisma.monitors.findFirst({ where: { id, user_id: userId, deleted_at: null }, select: { is_demo: true } });
  if (!m) throw notFound();
  if (m.is_demo) throw new HttpError(403, "DEMO_MONITOR_READONLY", "Demo monitors can't be changed");
}

export async function assertOwned(deps: Deps, userId: string, id: string): Promise<void> {
  const n = await deps.prisma.monitors.count({ where: { id, user_id: userId, deleted_at: null } });
  if (n !== 1) throw notFound();
}

/** `errorClass` says why a cron job's run failed or is unknown. The other types have one per region, so theirs is null. */
export async function listRounds(deps: Deps, userId: string, id: string, limit: number) {
  const type = await monitorType(deps, userId, id);
  if (type === undefined) throw notFound();
  const [column, join] = type === "HEARTBEAT"
    ? [Prisma.sql`c.error_class`, Prisma.sql`
        LEFT JOIN check_results c ON c.monitor_id = r.monitor_id AND c.scheduled_at = r.scheduled_at AND c.region = 'hb'`]
    : [Prisma.sql`NULL::text`, Prisma.empty];
  const rows = await deps.prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT r.scheduled_at, r.expected_regions, r.quorum::int AS quorum, r.verdict::text AS verdict, r.reporting::int AS reporting,
           r.failures::int AS failures, r.closed_at, r.close_reason::text AS close_reason, ${column} AS error_class
    FROM rounds r ${join}
    WHERE r.monitor_id = ${id}::uuid AND r.closed_at IS NOT NULL
    ORDER BY r.scheduled_at DESC
    LIMIT ${limit}`;
  return rows.map((r) => ({
    scheduledAt: r.scheduled_at, expectedRegions: r.expected_regions, quorum: r.quorum, verdict: r.verdict,
    reporting: r.reporting, failures: r.failures, closedAt: r.closed_at, closeReason: r.close_reason,
    errorClass: r.error_class,
  }));
}

export type HistoryRound = { scheduledAt: Date; verdict: string; regions: Record<string, boolean | null> };

/**
 * The newest closed rounds of every monitor the user has, oldest first, with each region's answer (null: none came).
 * One call for the whole dashboard. Two days back at most, so it reads three daily chunks.
 */
export async function history(deps: Deps, userId: string, rounds: number): Promise<Record<string, HistoryRound[]>> {
  const rows = await deps.prisma.$queryRaw<{ id: string; scheduled_at: Date; verdict: string; regions: Record<string, boolean | null> | null }[]>`
    SELECT m.id, r.scheduled_at, r.verdict::text AS verdict, c.regions
    FROM monitors m
    CROSS JOIN LATERAL (
      SELECT scheduled_at, verdict, expected_regions FROM rounds
      WHERE monitor_id = m.id AND closed_at IS NOT NULL AND scheduled_at > now() - interval '2 days'
      ORDER BY scheduled_at DESC LIMIT ${rounds}
    ) r
    LEFT JOIN LATERAL (
      SELECT jsonb_object_agg(e.region, cr.ok) AS regions
      FROM unnest(r.expected_regions) AS e(region)
      LEFT JOIN check_results cr ON cr.monitor_id = m.id AND cr.scheduled_at = r.scheduled_at AND cr.region = e.region
        AND cr.scheduled_at > now() - interval '2 days' -- true already; lets the planner skip the older chunks
    ) c ON true
    WHERE m.user_id = ${userId}::uuid AND m.deleted_at IS NULL
    ORDER BY m.id, r.scheduled_at`;
  const out: Record<string, HistoryRound[]> = {};
  for (const r of rows) (out[r.id] ??= []).push({ scheduledAt: r.scheduled_at, verdict: r.verdict, regions: r.regions ?? {} });
  return out;
}

/** DATABASE 5.6, latency chart; the window is `hours` instead of a fixed 24. */
export async function latency(deps: Deps, userId: string, id: string, hours: number) {
  await assertOwned(deps, userId, id);
  const rows = await deps.prisma.$queryRaw<{ bucket: Date; region: string; p50: number; p95: number }[]>`
    SELECT bucket, region, approx_percentile(0.5, latency) AS p50, approx_percentile(0.95, latency) AS p95
    FROM latency_1m
    WHERE monitor_id = ${id}::uuid AND bucket > now() - make_interval(hours => ${hours}::int)
    ORDER BY bucket, region`;
  return rows.map((r) => ({ bucket: r.bucket, region: r.region, p50: r.p50, p95: r.p95 }));
}

/** At most this many slowdowns in one answer, the newest. */
const REGRESSION_LIMIT = 100;
/** Two cities belong to one slowdown when they noticed it at most this many checks apart (evaluator, agreeIntervals). */
const AGREE_INTERVALS = 15;

export type RegressionView = {
  id: string; group: string; region: string; changepointAt: Date; detectedAt: Date; beforeMs: number; afterMs: number;
  deploy: { service: string; version: string; deployedAt: Date } | null;
};

/**
 * Lasting slowdowns found in the last `hours`, newest first, one row per city. Rows with the same `group` are one
 * slowdown seen by several cities; it is the id of that slowdown's first row here, not a stored value.
 */
export async function regressions(deps: Deps, userId: string, id: string, hours: number): Promise<RegressionView[]> {
  await assertOwned(deps, userId, id);
  const rows = await deps.prisma.$queryRaw<{
    id: string; region: string; changepoint_at: Date; detected_at: Date; before_ms: number; after_ms: number; interval_s: number;
    service: string | null; version: string | null; deployed_at: Date | null;
  }[]>`
    SELECT r.id::text AS id, r.region, r.changepoint_at, r.detected_at, r.before_ms, r.after_ms, m.interval_s,
           d.service, d.version, d.deployed_at
    FROM regressions r
    JOIN monitors m ON m.id = r.monitor_id AND m.user_id = r.user_id
    LEFT JOIN deploys d ON d.id = r.deploy_id AND d.user_id = r.user_id
    WHERE r.monitor_id = ${id}::uuid AND r.user_id = ${userId}::uuid
      AND r.detected_at > now() - make_interval(hours => ${hours}::int)
    ORDER BY r.detected_at DESC, r.region DESC
    LIMIT ${REGRESSION_LIMIT}`;
  let group = { id: "", last: 0, regions: new Set<string>() };
  return rows.reverse().map((r) => {
    const at = r.detected_at.getTime();
    if (group.id === "" || group.regions.has(r.region) || at - group.last > AGREE_INTERVALS * r.interval_s * 1000) {
      group = { id: r.id, last: at, regions: new Set() };
    }
    group.last = at;
    group.regions.add(r.region);
    return {
      id: r.id, group: group.id, region: r.region, changepointAt: r.changepoint_at, detectedAt: r.detected_at,
      beforeMs: r.before_ms, afterMs: r.after_ms,
      deploy: r.service !== null && r.version !== null && r.deployed_at !== null
        ? { service: r.service, version: r.version, deployedAt: r.deployed_at } : null,
    };
  }).reverse();
}

/** DATABASE 5.6, raw checks; the window is `minutes` instead of a fixed hour. */
export async function checks(deps: Deps, userId: string, id: string, minutes: number) {
  await assertOwned(deps, userId, id);
  const rows = await deps.prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT scheduled_at, region, ok, error_class, dns_ms, connect_ms, tls_ms, ttfb_ms, total_ms, is_anomaly, is_cold_start
    FROM check_results
    WHERE monitor_id = ${id}::uuid AND scheduled_at > now() - make_interval(mins => ${minutes}::int)
    ORDER BY scheduled_at, region`;
  return rows.map((r) => ({
    scheduledAt: r.scheduled_at, region: r.region, ok: r.ok, errorClass: r.error_class, dnsMs: r.dns_ms, connectMs: r.connect_ms,
    tlsMs: r.tls_ms, ttfbMs: r.ttfb_ms, totalMs: r.total_ms, isAnomaly: r.is_anomaly, isColdStart: r.is_cold_start,
  }));
}

export { decryptHeaders };
