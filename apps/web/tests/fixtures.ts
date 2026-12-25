import type { Alert, Channel, Delivery, DemoRound, DemoState, Incident, IncidentDetail, LatestResult, MonitorDetail, MonitorSummary, RoundRow, StatusPage } from "../src/api/types";

export const MID = "11111111-1111-4111-8111-111111111111";
export const MID2 = "22222222-2222-4222-8222-222222222222";
export const T = Date.parse("2026-12-15T12:00:00.000Z");
export const isoAt = (ms: number) => new Date(ms).toISOString();

export function latest(region: string, at: number, over: Partial<LatestResult> = {}): LatestResult {
  return {
    region, scheduledAt: isoAt(at), startedAt: isoAt(at + 50), receivedAt: isoAt(at + 400), source: "PROBE", ok: true,
    statusCode: 200, errorClass: null, errorDetail: null, dnsMs: 10, connectMs: 20, tlsMs: 30, ttfbMs: 40, totalMs: 120,
    resolvedIp: "203.0.113.10", tlsNotAfter: null, late: false, isAnomaly: false, isColdStart: false, ...over,
  };
}

export function detail(over: Partial<MonitorDetail> = {}): MonitorDetail {
  return {
    id: MID, type: "HTTP", name: "Shop", target: "https://shop.example.com/health", method: "GET", body: null,
    headerNames: ["Authorization"], expectStatus: [[200, 399]], keyword: null, keywordMode: null, followRedirects: false,
    maxLatencyMs: null, timeoutMs: 10000, intervalS: 60, regions: ["fra", "iad", "sin"], quorum: null,
    failureThreshold: 2, recoveryThreshold: 2, tags: [], configVersion: 1, pausedAt: null,
    createdAt: isoAt(T - 3600_000), updatedAt: isoAt(T - 3600_000),
    state: { verdict: "UP", verdictSince: isoAt(T - 600_000), regionStatus: { fra: { ok: true, ms: 120 }, iad: { ok: true, ms: 90 }, sin: { ok: true, ms: 200 } } },
    latest: [latest("fra", T), latest("iad", T, { totalMs: 90 }), latest("sin", T, { tlsMs: null, totalMs: 200 })],
    ...over,
  };
}

type HeartbeatView = NonNullable<MonitorDetail["heartbeat"]>;

/** A daily cron job that pinged at T; `hb` changes its heartbeat fields. */
export function cronDetail(hb: Partial<HeartbeatView> = {}, over: Partial<MonitorDetail> = {}): MonitorDetail {
  return detail({
    type: "HEARTBEAT", name: "Nightly backup", target: null, headerNames: [], regions: [], failureThreshold: 1, recoveryThreshold: 1,
    state: { verdict: "UP", verdictSince: isoAt(T), regionStatus: {} },
    latest: [latest("hb", T, { source: "HEARTBEAT_PING", statusCode: null, dnsMs: null, connectMs: null, tlsMs: null, ttfbMs: null, totalMs: 252_000, resolvedIp: null })],
    heartbeat: {
      periodS: 86_400, cronExpr: null, timezone: "UTC", graceS: 300, tokenPrefix: "AbC123", lastPingAt: isoAt(T), lastPingOk: true,
      lastRunMs: 252_000, startedAt: null, nextDueAt: isoAt(T + 86_400_000), scheduleError: null, ...hb,
    },
    ...over,
  });
}

/** A cron job that has never pinged. */
export const newCron = (over: Partial<MonitorDetail> = {}) =>
  cronDetail({ lastPingAt: null, lastPingOk: null, lastRunMs: null, nextDueAt: null }, { state: null, latest: [], ...over });

export function run(at: number, verdict: RoundRow["verdict"]): RoundRow {
  return {
    scheduledAt: isoAt(at), expectedRegions: ["hb"], quorum: 1, verdict, reporting: verdict === "UNKNOWN" ? 0 : 1,
    failures: verdict === "DOWN" ? 1 : 0, closedAt: isoAt(at + 1000), closeReason: "ALL_REPORTED",
  };
}

export function summary(id: string, name: string, over: Partial<MonitorSummary> = {}): MonitorSummary {
  return {
    id, name, type: "HTTP", target: `https://${name.toLowerCase()}.example.com/`, pausedAt: null,
    state: { verdict: "UP", verdictSince: isoAt(T - 600_000), regionStatus: { fra: { ok: true, ms: 100 }, iad: { ok: true, ms: 80 } } },
    ...over,
  };
}

/** LiveUpdate JSON (protobuf JSON mapping) with one result. */
export function liveJson(monitorId: string, region: string, at: number, verdict: string, ms: number, ok = true) {
  return {
    monitorId,
    verdict,
    verdictSinceMs: String(at),
    regions: { [region]: ok ? { ok, ms } : { ok } },
    results: [
      {
        result: {
          monitorId, region, ok, scheduledAtMs: String(at), startedAtMs: String(at + 10),
          timings: ok ? { dnsMs: 5, connectMs: 10, ttfbMs: 20, totalMs: ms } : { dnsMs: 5 }, statusCode: ok ? 200 : 0,
        },
        late: false,
      },
    ],
  };
}

export const regions = [
  { code: "fra", displayName: "Frankfurt", latitude: 50.1, longitude: 8.7 },
  { code: "iad", displayName: "Virginia", latitude: 38.9, longitude: -77.4 },
  { code: "sin", displayName: "Singapore", latitude: 1.35, longitude: 103.8 },
];

/* ---------- M4: incidents, channels, alerts ---------- */

export const IID = "33333333-3333-4333-8333-333333333333";
export const IID2 = "44444444-4444-4444-8444-444444444444";
export const CID = "55555555-5555-4555-8555-555555555555";
export const CID2 = "66666666-6666-4666-8666-666666666666";
export const AID = "77777777-7777-4777-8777-777777777777";

export function incident(over: Partial<Incident> = {}): Incident {
  return {
    id: IID, monitorId: MID, monitorName: "Shop", status: "OPEN",
    firstFailureAt: isoAt(T - 100_000), openedAt: isoAt(T), acknowledgedAt: null, resolvedAt: null,
    errorClass: "HTTP_5XX", failingRegions: ["fra", "iad", "sin"],
    summary: "Down in all 3 regions with HTTP_5XX. The server answers, but with 5xx errors: the application is failing.",
    timeToDetectMs: 100_000, durationMs: null, ...over,
  };
}

export function incidentDetail(over: Partial<IncidentDetail> = {}): IncidentDetail {
  return {
    ...incident(),
    timeline: [
      { id: "1", at: isoAt(T), kind: "OPENED", actor: "system", data: {} },
      { id: "2", at: isoAt(T + 1000), kind: "ALERT_QUEUED", actor: "system", data: { outbox_id: "a1", channel_id: "c1", event: "DOWN" } },
      { id: "3", at: isoAt(T + 2000), kind: "ALERT_DELIVERED", actor: "system",
        data: { channel_id: "c1", channel_type: "SLACK", event_type: "DOWN", attempts: 2, http_status: 200 } },
      { id: "4", at: isoAt(T + 60_000), kind: "ACKNOWLEDGED", actor: "user", data: {} },
      { id: "5", at: isoAt(T + 90_000), kind: "ACKNOWLEDGED", actor: "link", data: {} },
    ],
    alerts: [],
    ...over,
  };
}

export function channel(over: Partial<Channel> = {}): Channel {
  return {
    id: CID, type: "DISCORD", name: "#ops-alerts", enabled: true, verified: true, isDemoFeed: false,
    target: "discord.com/api/webhooks/1234…/••••", createdAt: isoAt(T - 86_400_000), ...over,
  };
}

export function alertRow(over: Partial<Alert> = {}): Alert {
  return {
    id: AID, channelId: CID, event: "TEST", status: "PENDING", attempts: 0, lastError: null,
    createdAt: isoAt(T), deliveredAt: null, ...over,
  };
}

export function delivery(over: Partial<Delivery> = {}): Delivery {
  return { id: "d1", outboxId: AID, attempt: 1, delivered: true, httpStatus: 204, latencyMs: 388, error: null, at: isoAt(T), ...over };
}

/* ---------- M4: the guest demo ---------- */

export const CHAOS = "99999999-9999-4999-8999-999999999999";

/** A round with fra/iad/sin; `fail` lists the failing regions. */
export function demoRound(at: number, verdict: DemoRound["verdict"], fail: string[] = [], over: Partial<Record<string, Partial<DemoRound["regions"][string]>>> = {}): DemoRound {
  const regions: DemoRound["regions"] = {};
  for (const r of ["fra", "iad", "sin"]) {
    regions[r] = { ok: !fail.includes(r), errorClass: fail.includes(r) ? "HTTP_5XX" : null, totalMs: 120, ...over[r] };
  }
  return { scheduledAt: isoAt(at), verdict, regions };
}

export function demoState(over: Partial<DemoState> = {}): DemoState {
  return {
    sessionId: "5b0c3f0e-0000-4000-8000-000000000000", expiresAt: isoAt(T + 86_400_000),
    mode: "healthy", modeSince: isoAt(T),
    monitors: { chaos: CHAOS, sleepy: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", public: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    rounds: [], incident: null, feed: [],
    limits: { nextClickAt: null, clicksLeftThisHour: 30 }, fastLane: true, ...over,
  };
}

/* ---------- M5: status pages ---------- */

export const PID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/** A page that isn't published, with one monitor on it. */
export function statusPage(over: Partial<StatusPage> = {}): StatusPage {
  const slug = over.slug ?? "acme";
  return {
    id: PID, slug, title: "Acme status", published: false, url: `https://status.example.com/${slug}`, updatedAt: isoAt(T),
    monitors: [{ monitorId: MID, displayName: "Service 1", position: 0 }], ...over,
  };
}
