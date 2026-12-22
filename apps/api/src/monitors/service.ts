import type { Prisma } from "../../generated/prisma/client.js";
import type { Deps } from "../app.js";
import { MonitorEvent_Op } from "../gen/keepalive/v1/events_pb.js";
import { isDenied } from "../lib/denylist.js";
import { HttpError } from "../lib/errors.js";
import { AAD_MONITOR_HEADERS, encrypt } from "../lib/secrets.js";
import { assertPublicMonitorUrl, UnsafeMonitorUrlError } from "../lib/ssrf.js";
import { publishMonitorEvent } from "./events.js";
import { changeSchedule, newPingToken, pingBase, rearm } from "./heartbeats.js";
import type { CreateHeartbeat, CreateHttpMonitor, UpdateHeartbeat, UpdateMonitor } from "./schemas.js";
import { decryptHeaders, type HeartbeatRow, monitorView, type MonitorRow, stateView, type StateRow, type TlsView } from "./views.js";

export const MEMBER_LIMIT = 20;
export const GUEST_LIMIT = 3;
/** Cron job monitors, inside the totals above. */
export const MEMBER_HEARTBEAT_LIMIT = 10;
export const GUEST_HEARTBEAT_LIMIT = 1;
export const GUEST_MIN_INTERVAL_S = 60;

type User = { id: string; isGuest: boolean };

const notFound = () => new HttpError(404, "NOT_FOUND", "Monitor not found");
const invalid = (message: string, path: string) =>
  new HttpError(400, "VALIDATION_FAILED", message, [{ path: [path], message }]);

async function assertTarget(deps: Deps, target: string): Promise<void> {
  // The denylist (D34) is checked before the DNS lookup. An unparsable URL falls through to the SSRF check.
  let host: string | undefined;
  try {
    host = new URL(target).hostname;
  } catch {}
  if (host && isDenied(host, deps.config.targetDenylist)) {
    throw new HttpError(400, "TARGET_DENIED", "This host has asked not to be monitored");
  }
  try {
    await assertPublicMonitorUrl(target, deps.config.ssrfAllow);
  } catch (e) {
    if (e instanceof UnsafeMonitorUrlError) throw new HttpError(400, "UNSAFE_TARGET", e.message);
    // DNS failures (ENOTFOUND and friends): the target can't be checked, so refuse it.
    throw new HttpError(400, "UNSAFE_TARGET", "The target's host could not be resolved");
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

/** Rules that need the merged row, the user or the regions table. */
async function checkRules(deps: Deps, user: User, m: Merged): Promise<void> {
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
  const enabled = new Set(await enabledRegions(deps));
  const unknown = m.regions.filter((r) => !enabled.has(r));
  if (unknown.length) throw invalid(`Unknown or disabled regions: ${unknown.join(", ")}`, "regions");
  if (m.quorum != null && m.quorum > m.regions.length) {
    throw invalid("quorum is at most the number of regions", "quorum");
  }
}

const MONITOR_COLUMNS = {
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

async function loadOwned(deps: Deps, userId: string, id: string): Promise<MonitorRow> {
  const row = await deps.prisma.monitors.findFirst({
    where: { id, user_id: userId, deleted_at: null },
    select: MONITOR_COLUMNS,
  });
  if (!row) throw notFound();
  return row as MonitorRow;
}

async function loadState(deps: Deps, m: MonitorRow) {
  const s = await deps.prisma.monitor_state.findUnique({
    where: { monitor_id: m.id },
    select: { verdict: true, verdict_since: true, region_status: true, tls_not_after: true, tls_issuer: true },
  });
  return { state: stateView(s as StateRow | null), tls: await tlsView(deps, m, s) };
}

/**
 * The stored certificate, or null. It outlives a change of the target, and only the evaluator may clear it,
 * so it counts once a check after the monitor's last change has seen it. Never for http:// targets. Two days
 * back at most: without a match (a new target that has no certificate) the query would read the whole history.
 */
async function tlsView(
  deps: Deps, m: MonitorRow, s: { tls_not_after: Date | null; tls_issuer: string | null } | null,
): Promise<TlsView | null> {
  if (!s?.tls_not_after || /^http:/i.test(m.target ?? "")) return null;
  const seen = await deps.prisma.$queryRaw<unknown[]>`
    SELECT 1 AS seen FROM check_results
    WHERE monitor_id = ${m.id}::uuid AND tls_not_after = ${s.tls_not_after.toISOString()}::timestamptz
      AND scheduled_at > greatest(${m.updated_at.toISOString()}::timestamptz, now() - interval '2 days')
    ORDER BY scheduled_at DESC LIMIT 1`;
  return seen.length ? { notAfter: s.tls_not_after.toISOString(), issuer: s.tls_issuer } : null;
}

/** DATABASE 5.6, dashboard query (plus type, target and paused_at for the list). */
export async function listMonitors(deps: Deps, userId: string) {
  const rows = await deps.prisma.$queryRaw<
    (StateRow & { id: string; name: string; type: string; target: string | null; paused_at: Date | null })[]
  >`
    SELECT m.id, m.name, m.type::text AS type, m.target, m.paused_at,
           s.verdict::text AS verdict, s.verdict_since, s.region_status
    FROM monitors m
    LEFT JOIN monitor_state s ON s.monitor_id = m.id
    WHERE m.user_id = ${userId}::uuid AND m.deleted_at IS NULL
    ORDER BY m.created_at, m.id`;
  return rows.map((r) => ({
    id: r.id, name: r.name, type: r.type, target: r.target, pausedAt: r.paused_at, state: stateView(r),
  }));
}

/**
 * Locks the user's row and checks the limits: paused monitors count, deleted and demo ones don't. The lock
 * serialises creates per user, so parallel requests can't overshoot.
 */
async function assertRoom(deps: Deps, tx: Prisma.TransactionClient, userId: string, heartbeat: boolean): Promise<void> {
  const users = await tx.$queryRaw<{ is_guest: boolean }[]>`
    SELECT is_guest FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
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

export async function createMonitor(deps: Deps, user: User, input: CreateHttpMonitor) {
  const regions = input.regions ?? (await enabledRegions(deps));
  await checkRules(deps, user, { ...input, regions });
  await assertTarget(deps, input.target);
  const enc = encryptHeaders(deps, input.headers);

  const row = await deps.prisma.$transaction(async (tx) => {
    await assertRoom(deps, tx, user.id, false);
    return tx.monitors.create({
      data: {
        user_id: user.id,
        type: input.type,
        name: input.name,
        target: input.target,
        method: input.method,
        ...enc,
        body: input.body,
        expect_status: input.expectStatus,
        keyword: input.keyword,
        keyword_mode: input.keywordMode,
        follow_redirects: input.followRedirects,
        max_latency_ms: input.maxLatencyMs,
        timeout_ms: input.timeoutMs,
        interval_s: input.intervalS,
        regions,
        quorum: input.quorum,
        failure_threshold: input.failureThreshold,
        recovery_threshold: input.recoveryThreshold,
        tls_warn_days: input.tlsWarnDays,
        tags: input.tags,
      },
      select: MONITOR_COLUMNS,
    });
  });
  await publishMonitorEvent(deps, row.id, MonitorEvent_Op.CREATED);
  // The same shape as getMonitor: a new monitor has no state and no results yet.
  return { ...monitorView(deps.config.encKeys, row as MonitorRow, null), state: null, tls: null, latest: [] };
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
      data: { monitor_id: row.id, token_hash: hash, token_prefix: prefix, period_s: input.periodS, grace_s: input.graceS },
      select: HEARTBEAT_COLUMNS,
    });
    return { row, hb };
  });
  await publishMonitorEvent(deps, row.id, MonitorEvent_Op.CREATED);
  return {
    monitor: { ...monitorView(deps.config.encKeys, row as MonitorRow, hb), state: null, tls: null, latest: [] },
    pingUrl: base + token,
  };
}

/** The config, its state, and the newest result per region from the last 24 h (the phase waterfall). */
export async function getMonitor(deps: Deps, userId: string, id: string) {
  const row = await loadOwned(deps, userId, id);
  const [{ state, tls }, hb, latest] = await Promise.all([
    loadState(deps, row),
    loadHeartbeat(deps, row),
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
    ...monitorView(deps.config.encKeys, row, hb),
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

export async function updateMonitor(deps: Deps, user: User, id: string, patch: UpdateMonitor) {
  await assertWritable(deps, user.id, id);
  const cur = await loadOwned(deps, user.id, id);
  const merged: Merged = {
    type: cur.type,
    method: patch.method ?? cur.method,
    body: patch.body !== undefined ? patch.body : cur.body,
    keyword: patch.keyword !== undefined ? patch.keyword : cur.keyword,
    keywordMode: patch.keywordMode !== undefined ? patch.keywordMode : cur.keyword_mode,
    intervalS: patch.intervalS ?? cur.interval_s,
    regions: patch.regions ?? cur.regions,
    quorum: patch.quorum !== undefined ? patch.quorum : cur.quorum,
  };
  await checkRules(deps, user, merged);
  if (patch.target !== undefined && patch.target !== cur.target) await assertTarget(deps, patch.target);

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
  if (Object.keys(data).length > 0) {
    const { count } = await deps.prisma.monitors.updateMany({ where: { id, user_id: user.id, deleted_at: null }, data });
    if (count !== 1) throw notFound();
    await publishMonitorEvent(deps, id, MonitorEvent_Op.UPDATED);
  }
  return getMonitor(deps, user.id, id);
}

/** Which rules a PATCH follows. False for a monitor that isn't the user's: updateMonitor answers 404. */
export async function isHeartbeat(deps: Deps, userId: string, id: string): Promise<boolean> {
  return (await deps.prisma.monitors.count({ where: { id, user_id: userId, deleted_at: null, type: "HEARTBEAT" } })) === 1;
}

/** Only a period or grace that differs from the stored one re-arms. */
export async function updateHeartbeat(deps: Deps, userId: string, id: string, patch: UpdateHeartbeat) {
  if (Object.values(patch).some((v) => v !== undefined)) {
    await deps.prisma.$transaction(async (tx) => {
      // Written for a new schedule too: configVersion and updatedAt move with every change.
      const count = await tx.$executeRaw`
        UPDATE monitors SET name = coalesce(${patch.name ?? null}::text, name), tags = coalesce(${patch.tags ?? null}::text[], tags)
        WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL`;
      if (count !== 1) throw notFound();
      await changeSchedule(tx, id, patch);
    });
    await publishMonitorEvent(deps, id, MonitorEvent_Op.UPDATED);
  }
  return getMonitor(deps, userId, id);
}

export async function setPaused(deps: Deps, userId: string, id: string, paused: boolean) {
  await assertWritable(deps, userId, id);
  const count = paused
    ? await deps.prisma.$executeRaw`
        UPDATE monitors SET paused_at = COALESCE(paused_at, now())
        WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL`
    : await deps.prisma.$transaction(async (tx) => {
        const [cur] = await tx.$queryRaw<{ paused: boolean; heartbeat: boolean }[]>`
          SELECT paused_at IS NOT NULL AS paused, type = 'HEARTBEAT' AS heartbeat FROM monitors
          WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL FOR UPDATE`;
        // Resuming one that runs must not move its deadline or drop a ping that waits to be published.
        if (cur?.paused && cur.heartbeat) await rearm(tx, id);
        return tx.$executeRaw`
          UPDATE monitors SET paused_at = NULL
          WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL`;
      });
  if (count !== 1) throw notFound();
  await publishMonitorEvent(deps, id, paused ? MonitorEvent_Op.PAUSED : MonitorEvent_Op.UPDATED);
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

async function assertOwned(deps: Deps, userId: string, id: string): Promise<void> {
  const n = await deps.prisma.monitors.count({ where: { id, user_id: userId, deleted_at: null } });
  if (n !== 1) throw notFound();
}

export async function listRounds(deps: Deps, userId: string, id: string, limit: number) {
  await assertOwned(deps, userId, id);
  const rows = await deps.prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT scheduled_at, expected_regions, quorum::int AS quorum, verdict::text AS verdict, reporting::int AS reporting,
           failures::int AS failures, closed_at, close_reason::text AS close_reason
    FROM rounds
    WHERE monitor_id = ${id}::uuid AND closed_at IS NOT NULL
    ORDER BY scheduled_at DESC
    LIMIT ${limit}`;
  return rows.map((r) => ({
    scheduledAt: r.scheduled_at, expectedRegions: r.expected_regions, quorum: r.quorum, verdict: r.verdict,
    reporting: r.reporting, failures: r.failures, closedAt: r.closed_at, closeReason: r.close_reason,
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
