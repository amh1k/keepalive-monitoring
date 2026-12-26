// What one chaos run records. Times are Unix milliseconds of the machine's one clock.

export type Monitor = {
  id: string; host: string; intervalS: number; broken: boolean; path: string;
  /** Where in its interval the scheduler places this monitor's slots. */
  jitterMs: number;
};
export type Round = {
  monitorId: string; slot: number; dispatchedAt: number | null; deadlineAt: number;
  verdict: string | null; reporting: number | null; failures: number | null; closedAt: number | null; reason: string | null;
};
export type Result = {
  monitorId: string; slot: number; region: string; source: string; startedAt: number; receivedAt: number;
  ok: boolean; status: number | null; errorClass: string | null; errorDetail: string | null; late: boolean; unhealthy: boolean;
};
/** One request at the fleet. Status 0: the probe gave up before the answer. */
export type Check = { seq: number; at: number; host: string; region: string; mode: string; latencyMs: number; status: number };
export type Incident = {
  id: string; monitorId: string; firstFailureAt: number; openedAt: number; resolvedAt: number | null; status: string;
};
export type OutboxRow = {
  id: string; key: string; incidentId: string | null; event: string; status: string; attempts: number;
  createdAt: number; deliveredAt: number | null; lastError: string | null;
};
export type Delivery = { key: string; attempt: number; delivered: boolean; httpStatus: number | null; error: string | null; at: number };
/** One request at the alert receiver. Abandoned: the notifier was gone before the delayed answer. */
export type Hook = { path: string; at: number; status: number; event: string; key: string; abandoned: boolean };

export type LockKind = "scheduler" | "evaluator";
/** A change of a leader lock's holder as seen by polling. Holder "?" means Postgres didn't answer. */
export type LockChange = { at: number; kind: LockKind; holder: string | null };
/** A line a scheduler or evaluator logged about leading. */
export type LeaderLine = { at: number; service: string; msg: string };
/** The results stream. lagS: newest entry minus the oldest unprocessed one; null while Redis didn't answer. */
export type BacklogSample = { at: number; lagS: number | null; pending: number | null; entries: number | null };
/** Something the harness did, or saw while injecting the fault. */
export type Step = { at: number; doneAt?: number; name: string; detail?: Record<string, unknown> };

export type Times = {
  startedAt: number;
  /** Every monitor had its normal UP rounds: the measuring window starts here. */
  readyAt: number | null;
  outageStart: number | null;
  /** When the fault was injected; the baseline has the same moment without a fault. */
  faultAt: number | null;
  /** When its removal began (see Fault in scenarios.ts). */
  faultRemovedAt: number | null;
  outageEnd: number | null;
  /** Incidents resolved and alerts settled, or the limit passed: the last slot that counts. */
  windowEnd: number | null;
  finishedAt: number;
};

export type Raw = {
  monitors: Monitor[]; rounds: Round[]; results: Result[]; checks: Check[]; incidents: Incident[]; outbox: OutboxRow[];
  deliveries: Delivery[]; hooks: Hook[]; locks: LockChange[]; backlog: BacklogSample[]; steps: Step[];
  systemEvents: { at: number; kind: string; region: string | null }[];
  leaderLog: LeaderLine[];
};

export type Metrics = Record<string, number | null>;
export type TimelineEvent = { at: number; kind: string; [k: string]: unknown };
export type Analysis = { metrics: Metrics; details: Record<string, unknown>; timeline: TimelineEvent[] };

/** complete: settled. limit: still open incidents or alerts when the time limit passed. Both are measured. */
export type RunStatus = "complete" | "limit" | "aborted" | "error";

export type RunFile = {
  schema: 1;
  id: string; scenario: string;
  /** The scenario plus every setting that differs from the default: runs of one label are comparable. */
  label: string;
  status: RunStatus; error: string | null;
  settings: Record<string, unknown>;
  build: Record<string, unknown>;
  environment: Record<string, unknown>;
  times: Times;
  raw: Raw | null;
  analysis: Analysis | null;
  logs: Record<string, { total: number; lines: string[] }>;
};
