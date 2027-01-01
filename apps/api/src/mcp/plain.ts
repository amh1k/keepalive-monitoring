// What a connection with write access sees: numbers, times, ids, our own codes, and text that the user typed on the
// website. Nothing that a monitored site, a CI job or an app wrote, because that could tell the assistant to change
// something (docs/PRODUCT_SPEC.md 4.13). Every field is built here, from an allow-list. Nothing comes from views.ts.
import { z } from "zod";
import type { DeployView } from "../deploys/service.js";
import type { IncidentDetail, IncidentView, TimelineEvent } from "../incidents/views.js";
import { isTimeZone } from "../monitors/schemas.js";
import type { checks, getMonitor, HistoryRound, listMonitors, listRounds, UserTexts } from "../monitors/service.js";
import type { Availability } from "../monitors/uptime.js";
import { isStrictCron } from "./appRules.js";
import { link, text } from "./text.js";
import { availability30d, toAvailability30d } from "./uptime.js";

const OTHER = "OTHER";
/** pkg/checks/classify.go and the evaluator's own. A test compares them. */
export const ERROR_CLASSES = [
  "DNS_NXDOMAIN", "DNS_SERVFAIL", "DNS_TIMEOUT", "TCP_REFUSED", "TCP_TIMEOUT", "TCP_RESET", "TLS_HANDSHAKE", "TLS_EXPIRED",
  "TLS_UNTRUSTED", "TLS_HOSTNAME", "HTTP_5XX", "HTTP_4XX", "HTTP_UNEXPECTED_STATUS", "TOO_MANY_REDIRECTS", "TIMEOUT_TTFB",
  "TIMEOUT_BODY", "LATENCY_EXCEEDED", "KEYWORD_MISSING", "KEYWORD_PRESENT", "BLOCKED_UNSAFE_TARGET", "UNKNOWN_ERROR",
  "HEARTBEAT_FAILED", "HEARTBEAT_MISSED", "PROBE_UNAVAILABLE",
] as const;
const STATUSES = ["UP", "DEGRADED", "DOWN", "UNKNOWN", "PENDING", "PAUSED"] as const;
const TYPES = ["HTTP", "KEYWORD", "TCP", "TLS", "HEARTBEAT"] as const;
const VERDICTS = ["UP", "DEGRADED", "DOWN", "UNKNOWN"] as const;
const KEYWORD_MODES = ["CONTAINS", "NOT_CONTAINS"] as const;
const INCIDENT_STATUSES = ["OPEN", "ACKNOWLEDGED", "RESOLVED"] as const;
const KINDS = [
  "OPENED", "REGIONS_CHANGED", "ALERT_QUEUED", "ALERT_DELIVERED", "ALERT_FAILED", "ACKNOWLEDGED", "NOTE", "STATUS_UPDATE",
  "DEPLOY_DETECTED", "GROUPED", "RESOLVED",
] as const;
const CHANNELS = ["DISCORD", "SLACK", "EMAIL", "WEBHOOK", "TELEGRAM"] as const;
const EVENTS = ["DOWN", "RECOVERED", "DEGRADED", "ANOMALY", "REGRESSION", "CERT_EXPIRY", "TEST"] as const;
const ALERT_STATUSES = ["PENDING", "SENDING", "DELIVERED", "FAILED", "SKIPPED"] as const;
const SKIPS = ["channel deleted", "channel disabled", "email not verified", "already recovered"] as const;
const SOURCES = ["WEBHOOK", "GITHUB", "DEMO"] as const;

/** A code from a list. One that isn't in it is not passed on. */
const code = <T extends string>(list: readonly T[], v: unknown): T | typeof OTHER => (list.includes(v as T) ? (v as T) : OTHER);
const maybeCode = <T extends string>(list: readonly T[], v: unknown) => (v == null ? null : code(list, v));
const codes = <T extends string>(list: readonly T[]) => z.enum([...list, OTHER]);

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const httpStatus = (v: unknown): number | null => (Number.isInteger(v) && Number(v) >= 100 && Number(v) <= 599 ? Number(v) : null);
const iso = (v: unknown): string | null => {
  const d = v instanceof Date ? v : new Date(typeof v === "string" ? v : NaN);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
/** Airport codes, and "hb" for a cron job. */
const isRegion = (v: unknown): v is string => typeof v === "string" && /^(?:hb|[a-z]{3})$/.test(v);
const regionsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isRegion) : []);

const time = z.string().describe("ISO 8601, UTC");
const maybe = { time: time.nullable(), number: z.number().nullable(), string: z.string().nullable(), boolean: z.boolean().nullable() };
const errorClass = codes(ERROR_CLASSES).nullable();

const texts = {
  name: maybe.string, nameSetByApp: z.boolean().describe("true: a connected app wrote the name, so it is not shown here"),
  target: maybe.string.describe("Without its query string"),
  targetSetByApp: z.boolean().describe("true: a connected app wrote the address, so it is not shown here"),
};
/** From userTexts, and never from the monitor itself: only that query knows who wrote them. */
const textsOf = (t: UserTexts | undefined) => ({
  name: text(t?.name ?? null, 100), nameSetByApp: t?.nameSetByApp ?? false,
  target: link(t?.target ?? null, 300), targetSetByApp: t?.targetSetByApp ?? false,
});

const statusOf = (m: { pausedAt: Date | null; state: { verdict: string } | null }) =>
  m.pausedAt ? "PAUSED" as const : code(STATUSES, m.state?.verdict ?? "PENDING");

export const monitorSummary = z.object({
  id: z.string(), ...texts, type: codes(TYPES), status: codes(STATUSES), statusSince: maybe.time,
  lastCheckAt: maybe.time.describe("The newest judged round. null: none in the last 2 days"),
  availability30d,
  regions: z.array(z.object({ region: z.string(), ok: z.boolean(), ms: maybe.number })),
  openIncident: z.object({ id: z.string(), status: codes(INCIDENT_STATUSES), openedAt: maybe.time, errorClass, failingRegions: z.array(z.string()) }).nullable(),
});

type ListedMonitor = Awaited<ReturnType<typeof listMonitors>>[number];

export function toMonitorSummary(
  m: ListedMonitor, t: UserTexts | undefined, last: HistoryRound | undefined, open: IncidentView | undefined, uptime: Availability | undefined,
): z.infer<typeof monitorSummary> {
  const regions = Object.entries((m.state?.regionStatus ?? {}) as Record<string, { ok?: unknown; ms?: unknown }>);
  return {
    id: m.id, ...textsOf(t), type: code(TYPES, m.type), status: statusOf(m), statusSince: iso(m.pausedAt ?? m.state?.verdictSince),
    lastCheckAt: iso(last?.scheduledAt),
    regions: regions.filter(([region]) => isRegion(region)).map(([region, r]) => ({ region, ok: r.ok === true, ms: num(r.ms) })),
    availability30d: toAvailability30d(uptime),
    openIncident: open ? {
      id: open.id, status: code(INCIDENT_STATUSES, open.status), openedAt: iso(open.openedAt),
      errorClass: maybeCode(ERROR_CLASSES, open.errorClass), failingRegions: regionsOf(open.failingRegions),
    } : null,
  };
}

export const monitorDetail = z.object({
  id: z.string(), ...texts, type: codes(TYPES), status: codes(STATUSES), statusSince: maybe.time,
  intervalS: z.number(), timeoutMs: z.number(), regions: z.array(z.string()),
  quorum: maybe.number.describe("Failing regions needed for DOWN; null is a majority"),
  failureThreshold: z.number().describe("Failed rounds in a row that open an incident"),
  recoveryThreshold: z.number().describe("Good rounds in a row that resolve it"),
  maxLatencyMs: maybe.number, tlsWarnDays: z.number(),
  expectStatus: z.array(z.array(z.number())).describe("Accepted HTTP status ranges, [from, to]"),
  keyword: maybe.string, keywordSetByApp: z.boolean().describe("true: a connected app wrote the keyword, so it is not shown here"),
  keywordMode: codes(KEYWORD_MODES).nullable(), certificateExpiresAt: maybe.time, tags: z.array(z.string()),
  services: z.array(z.string()).describe("Services whose deploys belong to this monitor"), createdAt: maybe.time,
  heartbeat: z.object({
    periodS: maybe.number, cronExpr: maybe.string, timezone: maybe.string, graceS: z.number(), lastPingAt: maybe.time,
    lastPingOk: maybe.boolean, lastRunMs: maybe.number, nextDueAt: maybe.time,
    hasScheduleError: z.boolean().describe("true: the cron expression can't be used; the website says why"),
  }).nullable().describe("Only for a cron job (type HEARTBEAT)"),
});

type FullMonitor = Awaited<ReturnType<typeof getMonitor>>;

const ranges = (v: unknown): number[][] =>
  (Array.isArray(v) ? v : []).filter((r): r is number[] => Array.isArray(r) && r.length === 2 && r.every((n) => httpStatus(n) !== null));

export function toMonitorDetail(m: FullMonitor, t: UserTexts | undefined): z.infer<typeof monitorDetail> {
  const h = m.heartbeat;
  return {
    id: m.id, ...textsOf(t), type: code(TYPES, m.type), status: statusOf(m), statusSince: iso(m.pausedAt ?? m.state?.verdictSince),
    intervalS: m.intervalS, timeoutMs: m.timeoutMs, regions: regionsOf(m.regions), quorum: m.quorum, failureThreshold: m.failureThreshold,
    recoveryThreshold: m.recoveryThreshold, maxLatencyMs: m.maxLatencyMs, tlsWarnDays: m.tlsWarnDays, expectStatus: ranges(m.expectStatus),
    keyword: text(t?.keyword ?? null, 256), keywordSetByApp: t?.keywordSetByApp ?? false, keywordMode: maybeCode(KEYWORD_MODES, m.keywordMode),
    certificateExpiresAt: iso(m.tls?.notAfter), tags: m.tags.map((x) => text(x, 64)), services: m.services.map((x) => text(x, 64)),
    createdAt: iso(m.createdAt),
    heartbeat: h && {
      periodS: h.periodS, cronExpr: h.cronExpr !== null && isStrictCron(h.cronExpr) ? h.cronExpr : null,
      timezone: isTimeZone(h.timezone) ? h.timezone : null, graceS: h.graceS, lastPingAt: iso(h.lastPingAt), lastPingOk: h.lastPingOk,
      lastRunMs: h.lastRunMs, nextDueAt: iso(h.nextDueAt), hasScheduleError: h.scheduleError !== null,
    },
  };
}

export const regionResult = z.object({
  region: z.string(), checkedAt: maybe.time, ok: z.boolean(), statusCode: maybe.number, errorClass,
  dnsMs: maybe.number, connectMs: maybe.number, tlsMs: maybe.number, ttfbMs: maybe.number, totalMs: maybe.number,
});

export const toRegionResults = (results: FullMonitor["latest"]): z.infer<typeof regionResult>[] =>
  results.flatMap((r) => (!isRegion(r.region) ? [] : [{
    region: r.region, checkedAt: iso(r.scheduledAt), ok: r.ok === true, statusCode: httpStatus(r.statusCode),
    errorClass: maybeCode(ERROR_CLASSES, r.errorClass), dnsMs: num(r.dnsMs), connectMs: num(r.connectMs), tlsMs: num(r.tlsMs),
    ttfbMs: num(r.ttfbMs), totalMs: num(r.totalMs),
  }]));

export const round = z.object({
  scheduledAt: maybe.time, verdict: codes(VERDICTS).nullable(), quorum: maybe.number, reporting: maybe.number, failures: maybe.number,
  errorClass: errorClass.describe("Only for a cron job; otherwise see regions"),
  regions: z.array(z.object({ region: z.string(), ok: z.boolean(), errorClass, totalMs: maybe.number })).nullable()
    .describe("A region that isn't listed gave no answer. null: the round is older than 2 days, so the answers were not looked up. Empty for a cron job"),
});

type Round = Awaited<ReturnType<typeof listRounds>>[number];
type Check = Awaited<ReturnType<typeof checks>>[number];

/** `since`: `results` holds the checks from then on. */
export const toRounds = (rounds: Round[], results: Check[], since: Date): z.infer<typeof round>[] => rounds.map((r) => {
  const at = iso(r.scheduledAt);
  return {
    scheduledAt: at, verdict: maybeCode(VERDICTS, r.verdict), quorum: num(r.quorum), reporting: num(r.reporting),
    failures: num(r.failures), errorClass: maybeCode(ERROR_CLASSES, r.errorClass),
    regions: (r.scheduledAt as Date) < since ? null : results.filter((c) => iso(c.scheduledAt) === at).flatMap((c) => (!isRegion(c.region) ? [] : [{
      region: c.region, ok: c.ok === true, errorClass: maybeCode(ERROR_CLASSES, c.errorClass), totalMs: num(c.totalMs),
    }])),
  };
});

export const incidentSummary = z.object({
  id: z.string(), monitorId: z.string(), monitorName: maybe.string,
  monitorNameSetByApp: z.boolean().describe("true: a connected app wrote the name, so it is not shown here"),
  status: codes(INCIDENT_STATUSES), firstFailureAt: maybe.time, openedAt: maybe.time, acknowledgedAt: maybe.time, resolvedAt: maybe.time,
  errorClass, failingRegions: z.array(z.string()), timeToDetectMs: z.number(), durationMs: maybe.number,
});

export function toIncidentSummary(i: IncidentView, t: UserTexts | undefined): z.infer<typeof incidentSummary> {
  const { name, nameSetByApp } = textsOf(t);
  return {
    id: i.id, monitorId: i.monitorId, monitorName: name, monitorNameSetByApp: nameSetByApp, status: code(INCIDENT_STATUSES, i.status),
    firstFailureAt: iso(i.firstFailureAt), openedAt: iso(i.openedAt), acknowledgedAt: iso(i.acknowledgedAt), resolvedAt: iso(i.resolvedAt),
    errorClass: maybeCode(ERROR_CLASSES, i.errorClass), failingRegions: regionsOf(i.failingRegions), timeToDetectMs: i.timeToDetectMs,
    durationMs: i.durationMs,
  };
}

const TIMELINE_LIMIT = 50;
const ALERT_LIMIT = 50;

const timelineEntry = z.object({
  at: maybe.time, kind: codes(KINDS), actor: z.enum(["system", "user", "link"]), errorClass: errorClass.optional(),
  failingRegions: z.array(z.string()).optional(), service: maybe.string.optional().describe("Only one that is linked to the monitor"),
  channelType: codes(CHANNELS).nullable().optional(), event: codes(EVENTS).nullable().optional(), attempts: maybe.number.optional(),
  httpStatus: maybe.number.optional(),
});

function toTimelineEntry({ at, kind, actor, data: d }: TimelineEvent, services: string[]): z.infer<typeof timelineEntry> {
  const base = { at: iso(at), kind: code(KINDS, kind), actor };
  switch (kind) {
    case "OPENED": return { ...base, errorClass: maybeCode(ERROR_CLASSES, d.error_class), failingRegions: regionsOf(d.failing_regions) };
    case "DEPLOY_DETECTED": return { ...base, service: linked(d.service, services) };
    case "ALERT_QUEUED": return { ...base, event: maybeCode(EVENTS, d.event) };
    case "ALERT_DELIVERED":
    case "ALERT_FAILED":
      return {
        ...base, channelType: maybeCode(CHANNELS, d.channel_type), event: maybeCode(EVENTS, d.event_type), attempts: num(d.attempts),
        httpStatus: httpStatus(d.http_status),
      };
    default: return base;
  }
}

/** A CI job chooses the name of its service. The user typed the ones that are linked. */
const linked = (service: unknown, services: string[]): string | null => services.find((s) => s === service) ?? null;

export const incidentDetail = incidentSummary.extend({
  timeline: z.array(timelineEntry).describe(`Oldest first, the last ${TIMELINE_LIMIT}`), timelineTruncated: z.boolean(),
  alerts: z.array(z.object({
    channelType: codes(CHANNELS), event: codes(EVENTS), status: codes(ALERT_STATUSES).describe("SKIPPED: it was never sent, skipReason says why"),
    skipReason: z.enum([...SKIPS, "other"]).nullable(), attempts: z.number(), error: maybe.string.describe("HTTP and a status, or other"),
    deliveredAt: maybe.time,
  })).describe(`The last ${ALERT_LIMIT}`),
  suspectedDeploy: z.object({ id: z.string(), service: maybe.string, deployedAt: maybe.time }).nullable(),
});

export const toIncidentDetail = (i: IncidentDetail, t: UserTexts | undefined, services: string[]): z.infer<typeof incidentDetail> => ({
  ...toIncidentSummary(i, t),
  timeline: i.timeline.slice(-TIMELINE_LIMIT).map((e) => toTimelineEntry(e, services)), timelineTruncated: i.timeline.length > TIMELINE_LIMIT,
  alerts: i.alerts.slice(-ALERT_LIMIT).map((a) => ({
    channelType: code(CHANNELS, a.channelType), event: code(EVENTS, a.event), status: code(ALERT_STATUSES, a.status),
    skipReason: a.skipReason === null ? null : SKIPS.find((s) => s === a.skipReason) ?? "other", attempts: a.attempts,
    error: a.lastError === null ? null : /^HTTP [1-5]\d\d\b/.exec(a.lastError)?.[0] ?? "other", deliveredAt: iso(a.deliveredAt),
  })),
  suspectedDeploy: i.suspectedDeploy && {
    id: i.suspectedDeploy.id, service: linked(i.suspectedDeploy.service, services), deployedAt: iso(i.suspectedDeploy.deployedAt),
  },
});

export const deploy = z.object({ id: z.string(), service: z.string(), source: codes(SOURCES), deployedAt: maybe.time });

/** listDeploys only finds linked services, so the user typed the name. */
export const toDeploy = (d: DeployView): z.infer<typeof deploy> =>
  ({ id: d.id, service: d.service, source: code(SOURCES, d.source), deployedAt: iso(d.deployedAt) });
