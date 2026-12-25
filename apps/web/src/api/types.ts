/** The REST shapes of apps/api/src/monitors/views.ts, monitors/service.ts and auth. Dates are ISO strings. */

export type VerdictName = "UP" | "DEGRADED" | "DOWN" | "UNKNOWN";

export type RegionStatus = Record<string, { ok: boolean; ms?: number }>;

export type MonitorState = { verdict: VerdictName; verdictSince: string; regionStatus: RegionStatus } | null;

export type MonitorType = "HTTP" | "KEYWORD";

export type MonitorSummary = {
  id: string;
  name: string;
  type: MonitorType;
  target: string;
  pausedAt: string | null;
  state: MonitorState;
};

export type LatestResult = {
  region: string;
  scheduledAt: string;
  startedAt: string | null;
  receivedAt: string | null;
  source: string | null;
  ok: boolean;
  statusCode: number | null;
  errorClass: string | null;
  errorDetail: string | null;
  dnsMs: number | null;
  connectMs: number | null;
  tlsMs: number | null;
  ttfbMs: number | null;
  totalMs: number | null;
  resolvedIp: string | null;
  tlsNotAfter: string | null;
  late: boolean;
  isAnomaly: boolean;
  isColdStart: boolean;
};

/** An inclusive [from, to] status code range. */
export type StatusRange = [number, number];

/** monitorView: the config as the API shows it (header names only, never values). */
export type MonitorConfig = {
  id: string;
  type: MonitorType;
  name: string;
  target: string;
  method: "GET" | "HEAD" | "POST";
  body: string | null;
  headerNames: string[];
  expectStatus: StatusRange[] | null;
  keyword: string | null;
  keywordMode: "CONTAINS" | "NOT_CONTAINS" | null;
  followRedirects: boolean;
  maxLatencyMs: number | null;
  timeoutMs: number;
  intervalS: number;
  regions: string[];
  quorum: number | null;
  failureThreshold: number;
  recoveryThreshold: number;
  tags: string[];
  configVersion: number;
  pausedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MonitorDetail = MonitorConfig & { state: MonitorState; latest: LatestResult[] };

export type CheckPoint = {
  scheduledAt: string;
  region: string;
  ok: boolean;
  dnsMs: number | null;
  connectMs: number | null;
  tlsMs: number | null;
  ttfbMs: number | null;
  totalMs: number | null;
  isAnomaly: boolean;
  isColdStart: boolean;
};

export type RoundRow = {
  scheduledAt: string;
  expectedRegions: string[];
  quorum: number;
  verdict: VerdictName | null;
  reporting: number;
  failures: number;
  closedAt: string | null;
  closeReason: string | null;
};

export type LatencyPoint = { bucket: string; region: string; p50: number; p95: number };

export type User = { id: string; email: string | null; isGuest: boolean; guestExpiresAt: string | null };

export type Region = { code: string; displayName: string; latitude: number; longitude: number };

/** The body of createMonitorSchema (apps/api/src/monitors/schemas.ts); optional fields take the API's defaults. */
export type CreateMonitorInput = {
  type: MonitorType;
  name: string;
  target: string;
  method?: "GET" | "HEAD" | "POST";
  body?: string | null;
  headers?: Record<string, string>;
  expectStatus?: StatusRange[];
  keyword?: string | null;
  keywordMode?: "CONTAINS" | "NOT_CONTAINS" | null;
  timeoutMs?: number;
  intervalS?: number;
  regions?: string[];
  quorum?: number | null;
  failureThreshold?: number;
  recoveryThreshold?: number;
  followRedirects?: boolean;
  maxLatencyMs?: number | null;
  tags?: string[];
};
