import type { Prisma } from "../../generated/prisma/client.js";
import { publicStatus } from "../alerts/status.js";
import type { Deps } from "../app.js";
import { MonitorEvent_Op } from "../gen/keepalive/v1/events_pb.js";
import { HttpError } from "../lib/errors.js";
import { chaosGapKey, chaosHourKey, chaosKey, demoIpKey, fastLaneKey } from "../lib/rediskeys.js";
import { AAD_CHANNEL_CONFIG, encrypt } from "../lib/secrets.js";
import { publishMonitorEvent } from "../monitors/events.js";
import { CHAOS_TTL_S, CLICK_GAP_MS, CLICKS_PER_HOUR, DEMO_SERVICE, followUpsFor, normalChecks, type PanelMode, SESSION_TTL_H } from "./modes.js";
import type { DemoRegionCell, DemoState } from "./views.js";

type User = { id: string; isGuest: boolean };

/** `deploy` is the demo deploy that came with the current mode, null when the mode was set without one. */
export type DemoStateWithDeploy = DemoState & {
  deploy: { service: string; version: string; deployedAt: string } | null;
  detection: {
    /** Normal checks that ran before the demo's first slow one, at most the 5 that are needed. */
    normalChecks: number;
    /** A slow check ran, whatever the mode is now. */
    slowSeen: boolean;
    /** A slowdown was found before the current mode was set. The slow answers are then what the next check is compared with. */
    foundBefore: boolean;
    /** The slowdown found since the current mode was set, with the deploy it names. */
    slowdown: { detectedAt: string; deploy: { service: string; version: string } | null } | null;
  };
};

/** Serialises demo creation, so the session cap holds under parallel sign-ins. */
const DEMO_LOCK = 7201010;

const noDemo = () => new HttpError(404, "NO_DEMO_SESSION", "This account has no demo session");
const busy = () => new HttpError(503, "DEMO_BUSY", "The demo has reached its limit of active guest sessions. Try again later, or sign up free.");
const dailyLimit = () => new HttpError(429, "DEMO_DAILY_LIMIT", "This network has started its 3 demos for today. Try again tomorrow, or sign up free.");
const ended = () => new HttpError(410, "DEMO_ENDED", "Your 24-hour demo has ended and its demo monitors were removed. Sign up to keep monitoring.");
const unavailable = () => new HttpError(503, "DEMO_UNAVAILABLE", "The demo is unavailable, try again shortly");

export type DemoRefusal = "off" | "busy" | "ip_limit";

const linkDemoService = (tx: Prisma.TransactionClient, monitorId: string) =>
  tx.$executeRaw`
    INSERT INTO monitor_deploy_links (monitor_id, service) VALUES (${monitorId}::uuid, ${DEMO_SERVICE}) ON CONFLICT DO NOTHING`;

/**
 * Adds the guest's next demo deploy, in the transaction that records the mode. The lock on the session makes
 * endDemo and this wait for each other, so no deploy is added to a demo that has just ended. now() is when this
 * transaction began, which can be before that end, so the clock is read instead.
 */
async function addDemoDeploy(tx: Prisma.TransactionClient, userId: string, sid: string): Promise<void> {
  const open = await tx.$queryRaw<{ one: number }[]>`
    SELECT 1 AS one FROM chaos_sessions
    WHERE id = ${sid}::uuid AND user_id = ${userId}::uuid AND expires_at > clock_timestamp() FOR UPDATE`;
  if (!open[0]) throw noDemo();
  await tx.$executeRaw`
    INSERT INTO deploys (user_id, service, version, source)
    SELECT ${userId}::uuid, ${DEMO_SERVICE}::text, '1.' || (count(*) + 1)::text || '.0', 'DEMO'::deploy_source
    FROM deploys WHERE user_id = ${userId}::uuid AND service = ${DEMO_SERVICE} AND source = 'DEMO'`;
}

/** Started demos from this address today; null when Redis can't say (the address limit is then skipped). */
async function startedFromIp(deps: Deps, ip: string | undefined): Promise<number | null> {
  if (!ip) return null;
  try {
    return Number((await deps.redis.get(demoIpKey(ip, new Date()))) ?? 0);
  } catch {
    return null;
  }
}

/**
 * D55: the session, three is_demo monitors, the demo-feed channel and one policy. Refused when the demo is
 * off, all KA_MAX_DEMO_SESSIONS are in use, or `ip` started KA_DEMO_SESSIONS_PER_IP today (final review I2).
 */
export async function createDemoForGuest(
  deps: Deps, userId: string, ip?: string,
): Promise<{ monitorIds: string[] } | { refused: DemoRefusal }> {
  const { targetUrl, publicUrl, maxSessions, sessionsPerIp } = deps.config.demo;
  if (!targetUrl) return { refused: "off" };
  const made = await deps.prisma.$transaction(async (tx): Promise<string[] | DemoRefusal> => {
    // Under the lock, so parallel sign-ins can't overshoot either limit.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${DEMO_LOCK})`;
    const fromIp = await startedFromIp(deps, ip);
    if (fromIp != null && fromIp >= sessionsPerIp) return "ip_limit";
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM chaos_sessions WHERE expires_at > now() AND user_id IS NOT NULL`;
    if (n >= maxSessions) return "busy";
    const [{ id: sid }] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO chaos_sessions (user_id, expires_at)
      VALUES (${userId}::uuid, now() + make_interval(hours => ${SESSION_TTL_H}::int)) RETURNING id`;
    await tx.$executeRaw`INSERT INTO chaos_truth (session_id, mode) VALUES (${sid}::uuid, 'healthy')`;
    const regions = (await tx.regions.findMany({ where: { enabled: true }, select: { code: true }, orderBy: { code: "asc" } }))
      .map((r) => r.code);
    const specs = [
      { name: "Demo target", target: `${targetUrl}/t/${sid}`, interval: 60, sleep: false },
      { name: "Demo target, sleeps when idle", target: `${targetUrl}/sleepy/${sid}`, interval: 120, sleep: true },
      { name: "Public site", target: publicUrl, interval: 60, sleep: false },
    ];
    const ids: string[] = [];
    for (const m of specs) {
      const [{ id }] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO monitors (user_id, type, name, target, interval_s, regions, failure_threshold, recovery_threshold,
                              timeout_ms, may_sleep, is_demo, chaos_session_id)
        VALUES (${userId}::uuid, 'HTTP', ${m.name}, ${m.target}, ${m.interval}, ${regions}::text[], 2, 2, 10000,
                ${m.sleep}, true, ${sid}::uuid)
        RETURNING id`;
      ids.push(id);
    }
    // The notifier sends every demo-feed row to KA_DEMO_DISCORD_WEBHOOK_URL (D62); the config only marks it.
    const enc = encrypt(deps.config.encKeys, Buffer.from(JSON.stringify({ demo: true }), "utf8"), AAD_CHANNEL_CONFIG);
    const feed = await tx.notification_channels.create({
      data: {
        user_id: userId, type: "DISCORD", name: "Demo feed", config_enc: new Uint8Array(enc.data), enc_key_id: enc.keyId,
        is_demo_feed: true, verified_at: new Date(),
      },
      select: { id: true },
    });
    await tx.notification_policies.create({
      data: { monitor_id: ids[0]!, channel_id: feed.id, user_id: userId, events: ["DOWN", "RECOVERED"] },
    });
    await linkDemoService(tx, ids[0]!);
    return ids;
  });
  if (typeof made === "string") {
    deps.log.info("demo session refused", { reason: made });
    return { refused: made };
  }
  if (ip) {
    try {
      const key = demoIpKey(ip, new Date());
      if ((await deps.redis.incr(key)) === 1) await deps.redis.expire(key, 2 * 24 * 3600);
    } catch (err) {
      deps.log.warn("demo address count not recorded", { err: String(err) });
    }
  }
  for (const id of made) await publishMonitorEvent(deps, id, MonitorEvent_Op.CREATED);
  return { monitorIds: made };
}

type SessionRow = { id: string; expires_at: Date };

async function activeSession(deps: Deps, userId: string): Promise<SessionRow> {
  const rows = await deps.prisma.$queryRaw<SessionRow[]>`
    SELECT id, expires_at FROM chaos_sessions
    WHERE user_id = ${userId}::uuid AND expires_at > now() ORDER BY created_at DESC LIMIT 1`;
  if (!rows[0]) throw noDemo();
  return rows[0];
}

/**
 * The guest's session; a guest who never got one (full, or the address limit) tries again here, so a
 * reload works once a slot frees. One whose session ended gets DEMO_ENDED: an ended demo isn't restarted.
 */
async function sessionOrStart(deps: Deps, userId: string, ip?: string): Promise<SessionRow> {
  try {
    return await activeSession(deps, userId);
  } catch (e) {
    if (!(e instanceof HttpError) || e.code !== "NO_DEMO_SESSION") throw e;
  }
  const users = await deps.prisma.$queryRaw<{ is_guest: boolean }[]>`SELECT is_guest FROM users WHERE id = ${userId}::uuid`;
  if (!users[0]?.is_guest) throw noDemo();
  const had = await deps.prisma.$queryRaw<{ one: number }[]>`
    SELECT 1 AS one FROM chaos_sessions WHERE user_id = ${userId}::uuid LIMIT 1`;
  if (had[0]) throw ended();
  const res = await createDemoForGuest(deps, userId, ip);
  if ("refused" in res) {
    if (res.refused === "busy") throw busy();
    if (res.refused === "ip_limit") throw dailyLimit();
    throw noDemo();
  }
  return activeSession(deps, userId);
}

/**
 * Ends what expired sessions left behind: their demo monitors are soft-deleted (and announced, so the
 * scheduler stops them), and the guest's demo feed and demo deploys go. Returns the number of monitors removed.
 */
export async function sweepEndedDemos(deps: Deps): Promise<number> {
  const deleted = await deps.prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE monitors m SET deleted_at = now()
      FROM chaos_sessions s
      WHERE m.chaos_session_id = s.id AND s.expires_at <= now() AND m.is_demo AND m.deleted_at IS NULL
      RETURNING m.id`;
    if (rows.length) {
      await tx.$executeRaw`DELETE FROM incidents WHERE monitor_id = ANY(${rows.map((r) => r.id)}::uuid[])`;
    }
    await tx.$executeRaw`
      DELETE FROM notification_channels c
      WHERE c.is_demo_feed
        AND NOT EXISTS (SELECT 1 FROM chaos_sessions s WHERE s.user_id = c.user_id AND s.expires_at > now())`;
    await tx.$executeRaw`
      DELETE FROM deploys d USING chaos_sessions e
      WHERE d.user_id = e.user_id AND d.service = ${DEMO_SERVICE} AND d.source = 'DEMO' AND e.expires_at <= now()
        AND NOT EXISTS (SELECT 1 FROM chaos_sessions s WHERE s.user_id = d.user_id AND s.expires_at > now())`;
    return rows;
  });
  for (const m of deleted) await publishMonitorEvent(deps, m.id, MonitorEvent_Op.DELETED);
  return deleted.length;
}

async function demoMonitors(deps: Deps, userId: string, sid: string) {
  const rows = await deps.prisma.monitors.findMany({
    where: { user_id: userId, chaos_session_id: sid, is_demo: true, deleted_at: null },
    select: { id: true, target: true },
  });
  const targetPath = (re: RegExp) => rows.find((r) => r.target && re.test(new URL(r.target).pathname))?.id ?? "";
  const chaos = targetPath(/^\/t\//);
  const sleepy = targetPath(/^\/sleepy\//);
  return { chaos, sleepy, public: rows.find((r) => r.id !== chaos && r.id !== sleepy)?.id ?? "" };
}

/** Redis reads for the panel; a Redis error shows the defaults rather than failing the page. */
async function limitsAndBudget(deps: Deps, sid: string, now: Date) {
  try {
    const [pttl, used, lane] = await Promise.all([
      deps.redis.pttl(chaosGapKey(sid)),
      deps.redis.get(chaosHourKey(sid, now)),
      deps.redis.get(fastLaneKey(now)),
    ]);
    return {
      limits: {
        nextClickAt: pttl > 0 ? new Date(now.getTime() + pttl).toISOString() : null,
        clicksLeftThisHour: Math.max(0, CLICKS_PER_HOUR - Number(used ?? 0)),
      },
      fastLane: Number(lane ?? 0) < deps.config.fastLaneMonthlyCap,
    };
  } catch {
    return { limits: { nextClickAt: null, clicksLeftThisHour: CLICKS_PER_HOUR }, fastLane: true };
  }
}

export async function getDemo(deps: Deps, userId: string, ip?: string): Promise<DemoStateWithDeploy> {
  const s = await sessionOrStart(deps, userId, ip);
  const monitors = await demoMonitors(deps, userId, s.id);
  // A demo deploy is written in its mode's transaction, so both have the same now().
  const [truth] = await deps.prisma.$queryRaw<{ mode: string; at: Date; service: string | null; version: string | null }[]>`
    SELECT t.mode, t.at, d.service, d.version
    FROM (SELECT mode, at FROM chaos_truth WHERE session_id = ${s.id}::uuid ORDER BY at DESC LIMIT 1) t
    LEFT JOIN deploys d ON d.user_id = ${userId}::uuid AND d.service = ${DEMO_SERVICE} AND d.source = 'DEMO' AND d.deployed_at = t.at`;
  const mode = truth?.mode ?? "healthy";
  const since = truth?.at ?? new Date();
  const chaosId = monitors.chaos || "00000000-0000-0000-0000-000000000000";

  const [rounds, checks, incidents, feed, first, found] = await Promise.all([
    deps.prisma.$queryRaw<{ scheduled_at: Date; verdict: string | null }[]>`
      SELECT scheduled_at, verdict::text AS verdict FROM rounds
      WHERE monitor_id = ${chaosId}::uuid AND scheduled_at >= ${since}::timestamptz - interval '60 seconds'
      ORDER BY scheduled_at DESC LIMIT 8`,
    deps.prisma.$queryRaw<{ scheduled_at: Date; region: string; ok: boolean; error_class: string | null; total_ms: number | null }[]>`
      SELECT scheduled_at, region, ok, error_class, total_ms FROM check_results
      WHERE monitor_id = ${chaosId}::uuid AND scheduled_at >= ${since}::timestamptz - interval '60 seconds'`,
    deps.prisma.$queryRaw<{ id: string; status: string; opened_at: Date; resolved_at: Date | null; summary: string | null }[]>`
      SELECT id, status::text AS status, opened_at, resolved_at, summary FROM incidents
      WHERE monitor_id = ${chaosId}::uuid AND user_id = ${userId}::uuid AND (status <> 'RESOLVED' OR resolved_at > ${since}::timestamptz)
      ORDER BY opened_at DESC LIMIT 1`,
    deps.prisma.$queryRaw<(Parameters<typeof publicStatus>[0] & { id: string; event: "DOWN" | "RECOVERED"; created_at: Date; summary: string | null })[]>`
      SELECT o.id, o.event_type::text AS event, o.status::text AS status, o.last_error, o.created_at, o.delivered_at,
             o.payload->>'summary' AS summary
      FROM outbox o JOIN notification_channels c ON c.id = o.channel_id
      WHERE o.user_id = ${userId}::uuid AND c.is_demo_feed AND o.event_type IN ('DOWN', 'RECOVERED')
      ORDER BY o.created_at DESC, o.id DESC LIMIT 20`,
    // The checks the evaluator learns from, with the same conditions as its detection.go. The first 30 settle the question.
    deps.prisma.$queryRaw<{ region: string; total_ms: number }[]>`
      SELECT c.region, c.total_ms FROM check_results c
      WHERE c.monitor_id = ${chaosId}::uuid
        AND c.scheduled_at >= (SELECT created_at FROM chaos_sessions WHERE id = ${s.id}::uuid)
        AND c.source = 'PROBE' AND c.ok AND NOT c.late AND NOT c.probe_unhealthy AND NOT c.is_cold_start AND c.total_ms IS NOT NULL
      ORDER BY c.scheduled_at, c.region LIMIT 30`,
    deps.prisma.$queryRaw<{ detected_at: Date; service: string | null; version: string | null }[]>`
      SELECT r.detected_at, d.service, d.version FROM regressions r
      LEFT JOIN deploys d ON d.id = r.deploy_id AND d.user_id = r.user_id
      WHERE r.monitor_id = ${chaosId}::uuid AND r.user_id = ${userId}::uuid
      ORDER BY r.detected_at`,
  ]);
  const { normal, slowSeen } = normalChecks(first);
  const now = found.find((r) => r.detected_at >= since);
  const cells = new Map<number, Record<string, DemoRegionCell>>();
  for (const c of checks) {
    const k = c.scheduled_at.getTime();
    const m = cells.get(k) ?? {};
    m[c.region] = { ok: c.ok, errorClass: c.error_class, totalMs: c.total_ms };
    cells.set(k, m);
  }
  const inc = incidents[0];
  return {
    sessionId: s.id,
    expiresAt: s.expires_at.toISOString(),
    mode,
    modeSince: since.toISOString(),
    monitors,
    rounds: rounds.map((r) => ({
      scheduledAt: r.scheduled_at.toISOString(),
      verdict: r.verdict as DemoState["rounds"][number]["verdict"],
      regions: cells.get(r.scheduled_at.getTime()) ?? {},
    })),
    incident: inc
      ? { id: inc.id, status: inc.status, openedAt: inc.opened_at.toISOString(), resolvedAt: inc.resolved_at?.toISOString() ?? null, summary: inc.summary }
      : null,
    feed: feed.map((f) => {
      const { status, skipReason, deliveredAt } = publicStatus(f);
      return { id: f.id, event: f.event, status, skipReason, createdAt: f.created_at.toISOString(), deliveredAt, summary: f.summary ?? "" };
    }),
    deploy: truth?.service && truth.version ? { service: truth.service, version: truth.version, deployedAt: since.toISOString() } : null,
    detection: {
      normalChecks: normal,
      slowSeen,
      foundBefore: found.some((r) => r.detected_at < since),
      slowdown: now
        ? { detectedAt: now.detected_at.toISOString(), deploy: now.service && now.version ? { service: now.service, version: now.version } : null }
        : null,
    },
    ...(await limitsAndBudget(deps, s.id, new Date())),
  };
}

/** D58, in order. The session is always the caller's own. `deploy` adds a demo deploy with the mode. */
export async function setChaosMode(deps: Deps, user: User, mode: PanelMode, deploy = false): Promise<DemoStateWithDeploy> {
  const s = await activeSession(deps, user.id);
  const sid = s.id;
  const now = new Date();
  let prev: string | null;
  try {
    // (1) one click per 5 s
    if ((await deps.redis.set(chaosGapKey(sid), "1", "PX", CLICK_GAP_MS, "NX")) !== "OK") {
      const pttl = await deps.redis.pttl(chaosGapKey(sid));
      const retryAfterMs = pttl > 0 ? pttl : CLICK_GAP_MS;
      throw new HttpError(429, "CHAOS_TOO_FAST", "One click every 5 seconds", { retryAfterMs });
    }
    // (2) 30 per hour
    const hourKey = chaosHourKey(sid, now);
    const used = await deps.redis.incr(hourKey);
    if (used === 1) await deps.redis.expire(hourKey, 3700);
    if (used > CLICKS_PER_HOUR) {
      throw new HttpError(429, "CHAOS_HOURLY_LIMIT", `At most ${CLICKS_PER_HOUR} clicks an hour`);
    }
    // (3) the mode the chaos target reads on every request
    prev = await deps.redis.get(chaosKey(sid));
    await deps.redis.set(chaosKey(sid), mode, "EX", CHAOS_TTL_S);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    deps.log.warn("chaos mode not set: redis", { err: String(e) });
    throw unavailable();
  }

  // (4) the truth, the TLS target swap and the session's expiry, together
  const { targetUrl, expiredUrl } = deps.config.demo;
  let chaosMonitor: string | undefined;
  try {
    chaosMonitor = await deps.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`INSERT INTO chaos_truth (session_id, mode) VALUES (${sid}::uuid, ${mode})`;
      if (deploy) await addDemoDeploy(tx, user.id, sid);
      const [m] = await tx.$queryRaw<{ id: string; target: string }[]>`
        SELECT id, target FROM monitors
        WHERE chaos_session_id = ${sid}::uuid AND user_id = ${user.id}::uuid AND is_demo AND deleted_at IS NULL
          AND target LIKE ${"%/t/" + sid}`;
      if (m && targetUrl) {
        const want = mode === "tls_expired" && expiredUrl ? `${expiredUrl}/t/${sid}` : `${targetUrl}/t/${sid}`;
        if (m.target !== want) await tx.$executeRaw`UPDATE monitors SET target = ${want} WHERE id = ${m.id}::uuid`;
      }
      // A demo that began before deploys were part of it has no link yet.
      if (deploy && m) await linkDemoService(tx, m.id);
      return m?.id;
    });
  } catch (e) {
    if (!(e instanceof HttpError)) deps.log.warn("chaos mode not recorded: database", { err: String(e) });
    try {
      if (prev == null) await deps.redis.del(chaosKey(sid));
      else await deps.redis.set(chaosKey(sid), prev, "EX", CHAOS_TTL_S);
    } catch (err) {
      deps.log.error("chaos mode not restored", { err: String(err) });
    }
    throw e instanceof HttpError ? e : unavailable();
  }

  // (5) an immediate round plus follow-ups (D59)
  if (chaosMonitor) {
    await publishMonitorEvent(deps, chaosMonitor, MonitorEvent_Op.FAST_LANE, { followUps: followUpsFor(mode) });
  }
  return getDemo(deps, user.id);
}

/** On upgrade: the demo set goes, the session ends. */
export async function endDemo(deps: Deps, userId: string): Promise<void> {
  const { deleted, sessions } = await deps.prisma.$transaction(async (tx) => {
    const sessions = await tx.$queryRaw<{ id: string }[]>`
      UPDATE chaos_sessions SET expires_at = now() WHERE user_id = ${userId}::uuid AND expires_at > now() RETURNING id`;
    const deleted = await tx.$queryRaw<{ id: string }[]>`
      UPDATE monitors SET deleted_at = now() WHERE user_id = ${userId}::uuid AND is_demo AND deleted_at IS NULL RETURNING id`;
    if (deleted.length) {
      await tx.$executeRaw`DELETE FROM incidents WHERE monitor_id = ANY(${deleted.map((r) => r.id)}::uuid[])`;
    }
    await tx.$executeRaw`DELETE FROM notification_channels WHERE user_id = ${userId}::uuid AND is_demo_feed`;
    await tx.$executeRaw`
      DELETE FROM deploys WHERE user_id = ${userId}::uuid AND service = ${DEMO_SERVICE} AND source = 'DEMO'`;
    return { deleted, sessions };
  });
  for (const s of sessions) {
    try {
      await deps.redis.del(chaosKey(s.id));
    } catch (err) {
      deps.log.warn("chaos key not deleted", { err: String(err) });
    }
  }
  for (const m of deleted) await publishMonitorEvent(deps, m.id, MonitorEvent_Op.DELETED);
}
