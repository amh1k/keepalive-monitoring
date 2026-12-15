import type { LatestResult, MonitorDetail, MonitorSummary } from "../src/api/types";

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
