import type { KeyRing } from "../lib/secrets.js";
import { AAD_MONITOR_HEADERS, decrypt } from "../lib/secrets.js";

export type MonitorRow = {
  id: string; type: string; name: string; target: string | null; method: string;
  headers_enc: Uint8Array | null; enc_key_id: number | null; body: string | null; expect_status: unknown;
  keyword: string | null; keyword_mode: string | null; follow_redirects: boolean; max_latency_ms: number | null;
  timeout_ms: number; interval_s: number; regions: string[]; quorum: number | null;
  failure_threshold: number; recovery_threshold: number; tls_warn_days: number; tags: string[]; config_version: number;
  paused_at: Date | null; created_at: Date; updated_at: Date;
};

export type StateRow = { verdict: string | null; verdict_since: Date | null; region_status: unknown };

export type HeartbeatRow = {
  period_s: number | null; cron_expr: string | null; timezone: string; grace_s: number; token_prefix: string;
  last_ping_at: Date | null; last_ping_ok: boolean | null; last_run_ms: number | null; last_start_at: Date | null;
  next_due_at: Date | null; schedule_error: string | null;
};

export type TlsView = { notAfter: string; issuer: string | null };

export function decryptHeaders(ring: KeyRing, row: Pick<MonitorRow, "headers_enc" | "enc_key_id">): Record<string, string> {
  if (!row.headers_enc || row.enc_key_id == null) return {};
  return JSON.parse(decrypt(ring, row.enc_key_id, row.headers_enc, AAD_MONITOR_HEADERS).toString("utf8"));
}

export function stateView(s: StateRow | null | undefined) {
  if (!s || s.verdict == null) return null;
  return { verdict: s.verdict, verdictSince: s.verdict_since, regionStatus: s.region_status };
}

function heartbeatView(h: HeartbeatRow) {
  return {
    periodS: h.period_s,
    cronExpr: h.cron_expr,
    timezone: h.timezone,
    graceS: h.grace_s,
    tokenPrefix: h.token_prefix,
    lastPingAt: h.last_ping_at,
    lastPingOk: h.last_ping_ok,
    lastRunMs: h.last_run_ms,
    startedAt: h.last_start_at,
    nextDueAt: h.next_due_at,
    scheduleError: h.schedule_error,
  };
}

/** The config as the API shows it: header names only, never values. `h` is a cron job's own row, `services` its deploy links. */
export function monitorView(ring: KeyRing, m: MonitorRow, h: HeartbeatRow | null, services: string[]) {
  return {
    id: m.id,
    type: m.type,
    name: m.name,
    target: m.target,
    method: m.method,
    body: m.body,
    headerNames: Object.keys(decryptHeaders(ring, m)),
    expectStatus: m.expect_status,
    keyword: m.keyword,
    keywordMode: m.keyword_mode,
    followRedirects: m.follow_redirects,
    maxLatencyMs: m.max_latency_ms,
    timeoutMs: m.timeout_ms,
    intervalS: m.interval_s,
    regions: m.regions,
    quorum: m.quorum,
    failureThreshold: m.failure_threshold,
    recoveryThreshold: m.recovery_threshold,
    tlsWarnDays: m.tls_warn_days,
    tags: m.tags,
    services,
    configVersion: m.config_version,
    pausedAt: m.paused_at,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
    heartbeat: h && heartbeatView(h),
  };
}
