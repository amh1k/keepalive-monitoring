/** The REST shapes of apps/api/src/monitors/views.ts, monitors/service.ts and auth. Dates are ISO strings. */

export type VerdictName = "UP" | "DEGRADED" | "DOWN" | "UNKNOWN";

export type RegionStatus = Record<string, { ok: boolean; ms?: number }>;

export type MonitorState = { verdict: VerdictName; verdictSince: string; regionStatus: RegionStatus } | null;

export type MonitorType = "HTTP" | "KEYWORD" | "TCP" | "TLS" | "HEARTBEAT";

export type MonitorSummary = {
  id: string;
  name: string;
  type: MonitorType;
  /** A URL, or host:port for TCP and TLS. Null for a cron job: it calls us. */
  target: string | null;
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
  /** A URL, or host:port for TCP and TLS. Null for a cron job. */
  target: string | null;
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
  /** Days before expiry of the first certificate warning. An older API leaves it out. */
  tlsWarnDays?: number;
  tags: string[];
  /** Services whose deploys belong to this monitor. An older API leaves it out. */
  services?: string[];
  configVersion: number;
  pausedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/** The certificate the last checks saw: null for http:// targets and until a check has seen one. */
export type MonitorTls = { notAfter: string; issuer: string | null };

/** A cron job's own fields. The ping URL is not among them: only creating and replacing it answer with one. */
export type Heartbeat = {
  /** Null when the schedule is a cron expression. */
  periodS: number | null;
  cronExpr: string | null;
  timezone: string;
  graceS: number;
  tokenPrefix: string;
  lastPingAt: string | null;
  lastPingOk: boolean | null;
  lastRunMs: number | null;
  /** A run that has called /start and not finished. */
  startedAt: string | null;
  /**
   * When the next ping is expected, before the grace time. Out of date while the monitor is paused. With an
   * expression it is set before the first ping too; null with no error means the scheduler hasn't read it yet.
   */
  nextDueAt: string | null;
  /** Why the expression can't be used. There is no deadline then. */
  scheduleError: string | null;
};

export type MonitorDetail = MonitorConfig & {
  state: MonitorState;
  latest: LatestResult[];
  tls?: MonitorTls | null;
  /** Null for every other type; an older API leaves it out. */
  heartbeat?: Heartbeat | null;
};

export type CheckPoint = {
  scheduledAt: string;
  region: string;
  ok: boolean;
  errorClass: string | null;
  dnsMs: number | null;
  connectMs: number | null;
  tlsMs: number | null;
  ttfbMs: number | null;
  totalMs: number | null;
  isAnomaly: boolean;
  isColdStart: boolean;
};

/** One closed round on the dashboard: every region that was asked, true for passed, null for no answer. */
export type HistoryRound = { scheduledAt: string; verdict: VerdictName; regions: Record<string, boolean | null> };

export type RoundRow = {
  scheduledAt: string;
  expectedRegions: string[];
  quorum: number;
  verdict: VerdictName | null;
  reporting: number;
  failures: number;
  closedAt: string | null;
  closeReason: string | null;
  /** Why a cron job's run failed; null for every other type. An older API leaves it out. */
  errorClass?: string | null;
};

/* ---------- one round (apps/api/src/monitors/round.ts) ---------- */

export type RoundResult = {
  region: string;
  source: "PROBE" | "HEARTBEAT_PING" | "HEARTBEAT_MISSED" | "PROBE_UNAVAILABLE";
  startedAt: string;
  receivedAt: string;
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
  /** Received after the round's deadline. */
  late: boolean;
  probeUnhealthy: boolean;
  isAnomaly: boolean;
  isColdStart: boolean;
};

export type RoundAlert = {
  channelType: string;
  channelName: string;
  event: "DOWN" | "RECOVERED";
  status: AlertStatus;
  skipReason: string | null;
  queuedAt: string;
  deliveredAt: string | null;
  attempts: number;
};

/** GET /monitors/:id/rounds/:scheduledAt. */
export type RoundDetail = {
  round: {
    scheduledAt: string;
    /** Null for a cron job. */
    dispatchedAt: string | null;
    deadlineAt: string;
    /** Null while the round is open, like the next four. */
    closedAt: string | null;
    closeReason: "ALL_REPORTED" | "DEADLINE" | null;
    verdict: VerdictName | null;
    reporting: number | null;
    failures: number | null;
    expectedRegions: string[];
    quorum: number;
    /** A region that sent nothing has no row. */
    results: RoundResult[];
    /** Closed rounds before this one, newest first, at most 30. */
    before: { scheduledAt: string; verdict: VerdictName }[];
    /** The incident that was open once this round had closed, or that this round resolved. Null for a failed round before it opened. */
    incident: {
      id: string;
      /** As it is now, like resolvedAt. */
      status: IncidentStatus;
      firstFailureAt: string;
      openedAt: string;
      resolvedAt: string | null;
      openedHere: boolean;
      resolvedHere: boolean;
    } | null;
    /** Queued by this round. A skipped alert is listed for 7 days only. */
    alerts: RoundAlert[];
  };
  /** The closed rounds next to this one. */
  previousAt: string | null;
  nextAt: string | null;
};

export type LatencyPoint = { bucket: string; region: string; p50: number; p95: number };

/** Guest monitors that didn't fit into the account, waiting for the member to pick (guest-to-account design). */
export type PendingMerge = {
  room: number;
  /** How many of the kept monitors may be cron jobs. An older API leaves it out. */
  cronRoom?: number;
  monitors: { id: string; name: string; type: string; target: string | null }[];
};

export type User = {
  id: string; email: string | null; isGuest: boolean; guestExpiresAt: string | null; hasPassword?: boolean;
  /** The address waiting for its confirmation link. */
  pendingEmail?: string | null;
  emailConfirmed?: boolean;
  pendingMerge?: PendingMerge | null;
};

/** Sign in with GitHub and Google (M4 Task 16). */
export type Provider = "github" | "google";
export type SignInMethods = {
  hasPassword: boolean;
  identities: { provider: Provider; email: string | null; createdAt: string; lastUsedAt: string | null }[];
};

export type Region = { code: string; displayName: string; latitude: number; longitude: number };

/** The bodies of createMonitorSchema (apps/api/src/monitors/schemas.ts); optional fields take the API's defaults. */
export type CreateHttpInput = {
  type: "HTTP" | "KEYWORD";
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
  tlsWarnDays?: number;
  tags?: string[];
  services?: string[];
};

/** It has no HTTP field and no latency limit: the API refuses them. */
export type CreatePortInput = Pick<
  CreateHttpInput, "name" | "timeoutMs" | "intervalS" | "regions" | "quorum" | "failureThreshold" | "recoveryThreshold" | "tags" | "services"
> & {
  type: "TCP" | "TLS";
  /** host:port, with an IPv6 address in brackets. */
  target: string;
  /** TLS only. */
  tlsWarnDays?: number;
};

export type CreateMonitorInput = CreateHttpInput | CreatePortInput;
/** A period, or an expression that always comes with its time zone. */
export type CronSchedule = { periodS: number } | { cronExpr: string; timezone: string };
type CronFields = { name: string; graceS?: number; services?: string[] };
export type CreateCronInput = { type: "HEARTBEAT" } & CronFields & CronSchedule;
/** The type can't change. */
export type UpdateMonitorInput =
  | Partial<Omit<CreateHttpInput, "type">>
  | Partial<Omit<CreatePortInput, "type">>
  | (Partial<CronFields> & (CronSchedule | { periodS?: never; cronExpr?: never; timezone?: never }));

/* ---------- M4: incidents (apps/api/src/incidents/views.ts) ---------- */

export type IncidentStatus = "OPEN" | "ACKNOWLEDGED" | "RESOLVED";

export type Incident = {
  id: string;
  monitorId: string;
  monitorName: string;
  status: IncidentStatus;
  firstFailureAt: string;
  openedAt: string;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  errorClass: string | null;
  failingRegions: string[];
  summary: string | null;
  timeToDetectMs: number;
  durationMs: number | null;
};

export type TimelineEvent = { id: string; at: string; kind: string; actor: "system" | "user" | "link"; data: Record<string, unknown> };

/** SKIPPED: ended without being sent. An older API says DELIVERED for it (see skipped.ts). */
export type AlertStatus = "PENDING" | "SENDING" | "DELIVERED" | "FAILED" | "SKIPPED";

export type IncidentAlert = {
  id: string;
  channelId: string;
  channelName: string;
  channelType: string;
  event: "DOWN" | "RECOVERED";
  status: AlertStatus;
  /** Why it was not sent, with SKIPPED. An older API leaves it out. */
  skipReason?: string | null;
  attempts: number;
  lastError: string | null;
  deliveredAt: string | null;
};

export type IncidentDetail = Incident & {
  timeline: TimelineEvent[];
  alerts: IncidentAlert[];
  /** The deploy named in the summary. Null without one, or when it has been deleted; an older API leaves it out. */
  suspectedDeploy?: { id: string; service: string; version: string; deployedAt: string } | null;
};

/** GET /ack/:token: only what the link may show (D54). */
export type LinkIncident = Pick<Incident, "id" | "monitorName" | "status" | "openedAt" | "summary">;

/* ---------- M4: channels, alerts, policies (apps/api/src/channels, alerts) ---------- */

export type ChannelType = "DISCORD" | "SLACK" | "EMAIL" | "WEBHOOK";

export type Channel = {
  id: string;
  type: ChannelType;
  name: string;
  enabled: boolean;
  verified: boolean;
  isDemoFeed: boolean;
  /** Masked: the full URL or address is never sent back (D67). */
  target: string;
  createdAt: string;
};

export type CreateChannelInput =
  | { type: "DISCORD" | "SLACK" | "WEBHOOK"; name: string; config: { url: string } }
  | { type: "EMAIL"; name: string; config: { to: string } };

export type Alert = {
  id: string;
  channelId: string;
  event: "DOWN" | "RECOVERED" | "TEST" | "CERT_EXPIRY" | "REGRESSION";
  status: AlertStatus;
  /** Why it was not sent, with SKIPPED. An older API leaves it out. */
  skipReason?: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
};

export type Delivery = {
  id: string;
  outboxId: string | null;
  attempt: number;
  delivered: boolean;
  httpStatus: number | null;
  latencyMs: number | null;
  error: string | null;
  at: string;
};

export type PolicyEvent = "DOWN" | "RECOVERED" | "CERT_EXPIRY" | "REGRESSION";
export type Policy = { channelId: string; events: PolicyEvent[] };

/* ---------- M4: the guest demo (apps/api/src/demo/views.ts) ---------- */

export type DemoRegionCell = { ok: boolean; errorClass: string | null; totalMs: number | null };

export type DemoRound = { scheduledAt: string; verdict: VerdictName | null; regions: Record<string, DemoRegionCell> };

export type DemoFeedRow = {
  id: string;
  event: "DOWN" | "RECOVERED";
  status: string;
  /** Why it was not sent, with SKIPPED. An older API leaves it out. */
  skipReason?: string | null;
  createdAt: string;
  deliveredAt: string | null;
  summary: string;
};

export type DemoState = {
  sessionId: string;
  expiresAt: string;
  mode: string;
  modeSince: string;
  monitors: { chaos: string; sleepy: string; public: string };
  /** The chaos monitor, newest first, at most 8, from modeSince − 60 s. */
  rounds: DemoRound[];
  /** The chaos monitor's newest incident that is unresolved or resolved after modeSince. */
  incident: { id: string; status: string; openedAt: string; resolvedAt: string | null; summary: string | null } | null;
  /** Demo-feed rows, newest first, at most 20. */
  feed: DemoFeedRow[];
  limits: { nextClickAt: string | null; clicksLeftThisHour: number };
  fastLane: boolean;
  /** The demo deploy that came with the current mode. An older API leaves it out. */
  deploy?: { service: string; version: string; deployedAt: string } | null;
  /** What is known about finding a slowdown in this demo. An older API leaves it out. */
  detection?: {
    /** Normal checks that ran before the demo's first slow one, at most the 5 that are needed. */
    normalChecks: number;
    slowSeen: boolean;
    /** A slowdown was found before the current mode was set. */
    foundBefore: boolean;
    /** The one found since then. */
    slowdown: { detectedAt: string; deploy: { service: string; version: string } | null } | null;
  };
};

/* ---------- M5: status pages (apps/api/src/status) ---------- */

export type StatusPageMonitor = { monitorId: string; displayName: string };

export type StatusPage = {
  id: string;
  slug: string;
  title: string;
  published: boolean;
  /** Where visitors read it. Null when the server has no address for status pages. */
  url: string | null;
  updatedAt: string;
  monitors: (StatusPageMonitor & { position: number })[];
};

/* ---------- M5: deploys (apps/api/src/deploys) ---------- */

export type Deploy = {
  id: string;
  service: string;
  version: string;
  commit: string | null;
  /** From the user's CI: check it again before it becomes a link. */
  url: string | null;
  source: string;
  deployedAt: string;
};

/** A lasting slowdown in one city. Rows with the same `group` are one slowdown. */
export type Regression = {
  id: string;
  group: string;
  region: string;
  changepointAt: string;
  detectedAt: string;
  beforeMs: number;
  afterMs: number;
  deploy: { service: string; version: string; deployedAt: string } | null;
};

/** What a token is for: one thing each. */
export type TokenScope = "deploys:write" | "read";

/** An app that asks to read the account (POST /api/v2/connect). `host` is where it is; the name is its own claim. */
export type ConnectQuestion = {
  id: string;
  /** No host: the app registered itself, so nothing but its own words says who it is. */
  app: { name: string; host: string | null };
  returnTo: { host: string; thisComputer: boolean };
  scopes: string[];
  /** Only when the API lets the user choose. Without it the app gets to read, everything. */
  choice?: {
    asksToWrite: boolean;
    emailConfirmed: boolean;
    monitors: { id: string; name: string; type: MonitorType; target: string | null }[];
  };
};
export type Access = "read" | "write";
export type ConnectReply = { allow: boolean; access?: Access; monitors?: "all" | string[] };
export type ConnectAnswer = { question: ConnectQuestion } | { refusal: { message: string; returnTo: { host: string; url: string } } };

/** An app that was allowed. */
export type Connection = {
  id: string;
  name: string;
  host: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  // An older API leaves these three out: every app reads everything then.
  returnHost?: string | null;
  access?: Access;
  /** Null: all of them. A list names the chosen ones that still exist. */
  monitors?: { id: string; name: string }[] | null;
};

export type AppChangeKind = "CREATED" | "UPDATED" | "PAUSED" | "RESUMED" | "ACKNOWLEDGED";
/** What an app changed. The fields have the API's names. */
export type AppChange = {
  id: string;
  at: string;
  kind: AppChangeKind;
  monitor: { id: string; name: string; deleted: boolean };
  app: { name: string; host: string | null };
  incidentId: string | null;
  changes: Record<string, { from: unknown; to: unknown }>;
  /** It can hide an outage. */
  risky: boolean;
  undoneAt: string | null;
  /** "changed": one of its settings was changed since. */
  undo: "possible" | "done" | "never" | "changed";
};
export type AppChanges = { changes: AppChange[]; more: boolean; unseenRisky: number };

/** A token as the list shows it. The token itself is only in the answer that creates it. */
export type ApiToken = { id: string; name: string; tokenPrefix: string; scopes: string[]; createdAt: string; lastUsedAt: string | null };
