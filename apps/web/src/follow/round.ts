/** One stored round as the player needs it: who was asked, what each city measured, and what was decided. */
import type { MonitorType, RoundDetail, RoundResult } from "../api/types";

export type CityResult = RoundResult;
export type StoredRound = RoundDetail["round"];

export type FollowMonitor = {
  name: string;
  type: MonitorType;
  /** A URL or host:port. Null when the page doesn't know it (the public sample) or there is none (a cron job). */
  target: string | null;
  intervalS: number;
  timeoutMs: number;
  failureThreshold: number;
  recoveryThreshold: number;
  followRedirects: boolean;
  maxLatencyMs: number | null;
};

/** "recorded": the public sample. "own": a round of the user's monitor. "example": a recorded round with something broken. */
export type Subject = { kind: "recorded" | "own" | "example"; monitor: FollowMonitor; round: StoredRound };

export const STEPS = ["due", "batch", "cities", "dns", "tcp", "tls", "request", "body", "answers", "vote", "streak", "alert"] as const;
export type StepId = (typeof STEPS)[number];
/** The steps a city times, in order. */
export const TIMED = ["dns", "tcp", "tls", "request", "body"] as const;
export type TimedStep = (typeof TIMED)[number];
export const isTimed = (s: StepId): s is TimedStep => (TIMED as readonly string[]).includes(s);

export const NO_PROBE = "PROBE_UNAVAILABLE";

/* ---------- lanes: one city's own stopwatch ---------- */

export type Seg = { step: TimedStep; start: number; ms: number; failed: boolean };
export type Lane = {
  region: string;
  result: CityResult | null;
  /** "none": no answer came. "out": our own probe could not be used, so there is no vote. */
  state: "pass" | "fail" | "out" | "none";
  segs: Seg[];
  /** The step that ended the check, when it failed. */
  failedAt: TimedStep | null;
  /** From the probe's start to its end. */
  total: number;
  /** From sending to receiving, on our server's clock. Null when a time is missing. */
  window: number | null;
  /** What the window holds besides the check. Not divided further: that isn't recorded. */
  other: number;
};

const diff = (a: string | null, b: string | null) => (a === null || b === null ? null : Date.parse(b) - Date.parse(a));

/** Which step ended a failed check: pkg/checks names the class after the step in progress, or what came back in it. */
export function failedStep(r: CityResult): TimedStep | null {
  const c = r.errorClass ?? "";
  if (r.ok || c === NO_PROBE) return null;
  if (c.startsWith("DNS_") || c === "BLOCKED_UNSAFE_TARGET") return "dns";
  if (c === "TCP_REFUSED" || c === "TCP_TIMEOUT") return "tcp";
  if (c.startsWith("TLS_")) return "tls";
  if (c.startsWith("HTTP_") || c === "TIMEOUT_TTFB" || c === "TOO_MANY_REDIRECTS") return "request";
  if (c.startsWith("KEYWORD_") || c === "TIMEOUT_BODY" || c === "LATENCY_EXCEEDED") return "body";
  // A reset, or an unknown error: the step after the last one that finished.
  if (r.dnsMs === null) return "dns";
  if (r.connectMs === null) return "tcp";
  return r.ttfbMs === null ? "request" : "body";
}

export function laneOf(s: Subject, region: string): Lane {
  const { round, monitor } = s;
  const r = round.results.find((x) => x.region === region) ?? null;
  const empty: Lane = { region, result: r, state: "none", segs: [], failedAt: null, total: 0, window: null, other: 0 };
  if (!r) return empty;
  const window = diff(round.dispatchedAt, r.receivedAt);
  if (r.errorClass === NO_PROBE || r.source === NO_PROBE) return { ...empty, state: "out", window };
  const failedAt = failedStep(r);
  const noName = isAddress(hostOf(monitor.target));
  const times: [TimedStep, number | null][] = [["dns", noName ? null : r.dnsMs], ["tcp", r.connectMs], ["tls", r.tlsMs], ["request", r.ttfbMs]];
  const segs: Seg[] = [];
  let at = 0;
  for (const [step, ms] of times) {
    if (ms === null) continue;
    segs.push({ step, start: at, ms, failed: failedAt === step });
    at += ms;
  }
  const total = Math.max(r.totalMs ?? at, at);
  const rest = total - at;
  // What is left belongs to the body once the first byte has arrived, and otherwise to the step that never finished.
  if (r.ttfbMs !== null) segs.push({ step: "body", start: at, ms: rest, failed: failedAt === "body" });
  else if (failedAt !== null && !segs.some((x) => x.step === failedAt)) segs.push({ step: failedAt, start: at, ms: rest, failed: true });
  return { region, result: r, state: r.ok ? "pass" : "fail", segs, failedAt, total, window, other: window === null ? 0 : Math.max(0, window - total) };
}

export const lanesOf = (s: Subject): Lane[] => s.round.expectedRegions.map((r) => laneOf(s, r));
export const segOf = (l: Lane, step: StepId): Seg | undefined => l.segs.find((x) => x.step === step);

/** How much slower than real the city lanes play, one factor for all of them. Below 1 they play faster. */
export function paceOf(longestMs: number): number {
  return [200, 100, 50, 20, 10, 5, 2, 1, 1 / 2, 1 / 3].find((f) => longestMs * f <= 15_000) ?? 1 / 5;
}
export const paceText = (f: number) => (f === 1 ? "at real speed" : f > 1 ? `${f} times slower than real` : `${Math.round(1 / f)} times faster than real`);

/* ---------- the seconds line: our server's clock ---------- */

export type Outer = {
  /** Due to sent. */
  wait: number;
  /** Sent to the last answer that counted, or to the deadline. */
  window: number;
  /** Last answer to verdict. */
  judged: number;
  deadline: number;
  /** When each city's answer arrived, after sending. */
  arrivals: { region: string; ms: number }[];
};

export function outerOf({ round }: Subject): Outer | null {
  const { dispatchedAt, scheduledAt, closedAt, deadlineAt } = round;
  if (dispatchedAt === null) return null;
  const received = round.results.flatMap((r) => {
    const ms = diff(dispatchedAt, r.receivedAt);
    return ms === null ? [] : [{ region: r.region, ms, answered: r.errorClass !== NO_PROBE && r.source !== NO_PROBE }];
  });
  // For a probe that could not be used, the scheduler notes when it gave up. That closes the round, but is no answer.
  const arrivals = received.filter((a) => a.answered);
  const deadline = Math.max(0, diff(dispatchedAt, deadlineAt) ?? 0);
  const closed = diff(dispatchedAt, closedAt);
  const last = Math.max(0, ...received.map((a) => a.ms));
  const window = round.closeReason === "DEADLINE" ? deadline : closed === null ? last : Math.min(last, closed);
  return { wait: Math.max(0, diff(scheduledAt, dispatchedAt) ?? 0), window, judged: closed === null ? 0 : Math.max(0, closed - window), deadline, arrivals };
}

/* ---------- targets ---------- */

/** The host of a URL or host:port, without brackets. */
export function hostOf(target: string | null): string {
  if (!target) return "";
  try {
    return new URL(target.includes("://") ? target : `tcp://${target}`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
}
export const isAddress = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
export const usesTls = (m: FollowMonitor) => m.type === "TLS" || (m.type !== "TCP" && (m.target === null || m.target.startsWith("https:")));

/* ---------- what each step means in this round ---------- */

export type StepState =
  | { is: "done" }
  /** A failure seen from the chosen city, or a round judged Down. */
  | { is: "failed" }
  /** Why it did not happen. */
  | { is: "skipped"; why: string };

export function stepState(s: Subject, step: StepId, lane: Lane | undefined): StepState {
  const { round, monitor } = s;
  const skip = (why: string): StepState => ({ is: "skipped", why });
  if (isTimed(step)) {
    if (!lane || lane.state === "none") return skip("This city sent no answer, so none of its steps are recorded.");
    if (lane.state === "out") return skip("Our own probe in this city could not run the check, so there is nothing to show and it has no vote.");
    if (lane.failedAt === step) return { is: "failed" };
    if (segOf(lane, step)) return { is: "done" };
    if (step === "dns") return skip("The target is an IP address, so there is no name to look up.");
    if (step === "tls" && !usesTls(monitor)) return skip("The target doesn't use TLS.");
    if ((monitor.type === "TCP" || monitor.type === "TLS") && (step === "request" || step === "body")) {
      return skip(monitor.type === "TCP" ? "A TCP check ends once the connection is open." : "A TLS check ends once the handshake is done.");
    }
    return skip("Not reached: an earlier step failed.");
  }
  if (step === "vote" && round.verdict === "DOWN") return { is: "failed" };
  const { incident } = round;
  const changed = incident?.openedHere || incident?.resolvedHere;
  if (step === "streak" && round.verdict !== "DOWN" && !changed) return skip("No Down round to count.");
  if (step === "alert" && !changed) return skip("No incident opened or was resolved.");
  return { is: "done" };
}

/** "0.85 s", "14.2 s", "28 ms". */
export function formatSeconds(n: number): string {
  if (n === 0) return "0 s";
  if (n < 100) return `${n} ms`;
  return `${(n / 1000).toLocaleString("en-US", { maximumFractionDigits: n < 10_000 ? 2 : 1 })} s`;
}
