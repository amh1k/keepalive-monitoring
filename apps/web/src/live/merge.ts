/**
 * Monotonic merging of live updates and REST snapshots (D27). A REST response that started
 * before a live update must never overwrite it.
 */
import type { CheckPoint, Heartbeat, LatestResult, MonitorDetail, MonitorSummary, RegionStatus, VerdictName } from "../api/types";
import { CRON_REGION, isPing } from "../components/cron";
import { Verdict, type LiveResult, type LiveUpdate } from "../gen/keepalive/v1/events_pb";

/** A monitor with `asOf`: the newest result scheduledAt (ms) it contains. */
export type MonitorData = MonitorDetail & { asOf: number };

export function verdictName(v: Verdict): VerdictName {
  switch (v) {
    case Verdict.UP:
      return "UP";
    case Verdict.DEGRADED:
      return "DEGRADED";
    case Verdict.DOWN:
      return "DOWN";
    default:
      return "UNKNOWN";
  }
}

const iso = (ms: bigint | undefined): string | null => (ms ? new Date(Number(ms)).toISOString() : null);
const orNull = <T>(v: T | undefined | "" | 0): T | null => (v === undefined || v === "" || v === 0 ? null : v);
const timeOf = (iso: string) => Date.parse(iso);

export function checkFromLive(r: LiveResult): CheckPoint {
  const res = r.result;
  const t = res?.timings;
  return {
    scheduledAt: iso(res?.scheduledAtMs) ?? new Date(0).toISOString(),
    region: res?.region ?? "",
    ok: res?.ok ?? false,
    errorClass: orNull(res?.errorClass),
    dnsMs: t?.dnsMs ?? null,
    connectMs: t?.connectMs ?? null,
    tlsMs: t?.tlsMs ?? null,
    ttfbMs: t?.ttfbMs ?? null,
    totalMs: t?.totalMs ?? null,
    isAnomaly: r.isAnomaly,
    isColdStart: false,
  };
}

export function latestFromLive(r: LiveResult): LatestResult {
  const res = r.result;
  const c = checkFromLive(r);
  return {
    ...c,
    startedAt: iso(res?.startedAtMs),
    receivedAt: null,
    source: null,
    statusCode: orNull(res?.statusCode),
    errorDetail: orNull(res?.errorDetail),
    resolvedIp: orNull(res?.resolvedIp),
    tlsNotAfter: iso(res?.tlsNotAfterMs),
    late: r.late,
  };
}

export function withAsOf(raw: MonitorDetail): MonitorData {
  // Defensive: a response without results (older API) must not crash the cache update.
  const d = { ...raw, latest: raw.latest ?? [] };
  const asOf = d.latest.reduce((m, l) => Math.max(m, timeOf(l.scheduledAt)), 0);
  return { ...d, asOf };
}

function stateFromLive(u: LiveUpdate): NonNullable<MonitorDetail["state"]> {
  const regionStatus: RegionStatus = {};
  for (const [code, s] of Object.entries(u.regions)) {
    if (code === CRON_REGION) continue; // not a city: the verdict says it all
    regionStatus[code] = s.ms === undefined ? { ok: s.ok } : { ok: s.ok, ms: s.ms };
  }
  return { verdict: verdictName(u.verdict), verdictSince: iso(u.verdictSinceMs) ?? new Date(0).toISOString(), regionStatus };
}

/** Keeps each region's newer latest result. */
function mergeLatest(a: LatestResult[], b: LatestResult[]): LatestResult[] {
  const byRegion = new Map<string, LatestResult>();
  for (const l of [...a, ...b]) {
    const cur = byRegion.get(l.region);
    if (!cur || timeOf(l.scheduledAt) >= timeOf(cur.scheduledAt)) byRegion.set(l.region, l);
  }
  return [...byRegion.values()].sort((x, y) => x.region.localeCompare(y.region));
}

const pingTime = (h: Heartbeat) => (h.lastPingAt === null ? 0 : timeOf(h.lastPingAt));

/** A live ping, in the cron job's own fields. The next one is expected a period later; for an expression, the API knows. */
function applyPing(h: Heartbeat, results: LatestResult[]): Heartbeat {
  const ping = results.filter(isPing).sort((a, b) => timeOf(b.scheduledAt) - timeOf(a.scheduledAt))[0];
  if (!ping || timeOf(ping.scheduledAt) <= pingTime(h)) return h;
  const nextDueAt = h.periodS === null ? null : new Date(timeOf(ping.scheduledAt) + h.periodS * 1000).toISOString();
  return { ...h, lastPingAt: ping.scheduledAt, lastPingOk: ping.ok, lastRunMs: ping.totalMs, startedAt: null, nextDueAt };
}

/** The settings of the snapshot, and the newer ping of the two. */
function mergePing(old: Heartbeat, fresh: Heartbeat): Heartbeat {
  if (pingTime(old) <= pingTime(fresh)) return fresh;
  const { lastPingAt, lastPingOk, lastRunMs, startedAt, nextDueAt } = old;
  return { ...fresh, lastPingAt, lastPingOk, lastRunMs, startedAt, nextDueAt };
}

/** Applies a live update: the state only if it is at least as new; latest per region by scheduledAt. */
export function applyLive(d: MonitorData, u: LiveUpdate): MonitorData {
  if (u.monitorId && u.monitorId !== d.id) return d;
  const fresh = u.results.filter((r) => r.result).map(latestFromLive);
  const newest = fresh.reduce((m, l) => Math.max(m, timeOf(l.scheduledAt)), 0);
  const stateIsNew = fresh.length === 0 || newest >= d.asOf;
  return {
    ...d,
    state: stateIsNew ? stateFromLive(u) : d.state,
    latest: mergeLatest(d.latest, fresh),
    ...(d.heartbeat && { heartbeat: applyPing(d.heartbeat, fresh) }),
    asOf: Math.max(d.asOf, newest),
  };
}

/** A REST snapshot over cached data: config from the snapshot; state and latest monotonic. */
export function mergeSnapshot(old: MonitorData | undefined, fresh: MonitorData): MonitorData {
  if (!old || old.id !== fresh.id) return fresh;
  return {
    ...fresh,
    state: fresh.asOf >= old.asOf ? fresh.state : old.state,
    latest: mergeLatest(old.latest, fresh.latest),
    ...(old.heartbeat && fresh.heartbeat && { heartbeat: mergePing(old.heartbeat, fresh.heartbeat) }),
    asOf: Math.max(old.asOf, fresh.asOf),
  };
}

/** Unions check points by (region, scheduledAt), sorted by time, dropping those older than the window. */
export function mergeChecks(old: CheckPoint[], add: CheckPoint[], windowMs: number, now: number): CheckPoint[] {
  const cutoff = now - windowMs;
  const byKey = new Map<string, CheckPoint>();
  for (const c of [...old, ...add]) {
    if (timeOf(c.scheduledAt) <= cutoff) continue;
    const key = `${c.region}|${timeOf(c.scheduledAt)}`;
    // A live result doesn't say that it was a cold start: only a read does.
    byKey.set(key, byKey.get(key)?.isColdStart ? { ...c, isColdStart: true, isAnomaly: false } : c);
  }
  return [...byKey.values()].sort(
    (a, b) => timeOf(a.scheduledAt) - timeOf(b.scheduledAt) || a.region.localeCompare(b.region),
  );
}

/** Applies a live update to the dashboard list; only the matching monitor changes. */
export function applyLiveToList(list: MonitorSummary[], u: LiveUpdate): MonitorSummary[] {
  if (!list.some((m) => m.id === u.monitorId)) return list;
  return list.map((m) => (m.id === u.monitorId ? { ...m, state: stateFromLive(u) } : m));
}
