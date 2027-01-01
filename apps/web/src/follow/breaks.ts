/**
 * "Break it": a recorded round with one thing wrong, worked out here in the browser. Nothing is sent and no real
 * target changes. The error class and the steps that still get a time are those the probe really records:
 * pkg/checks/testdata/breaks.json holds them, and a Go test runs the probe's own check against each.
 */
import type { CityResult, StoredRound, Subject, TimedStep } from "./round";
import { countRound, decide, streakBefore } from "./rule";

export type BreakId = "wrong-name" | "closed-port" | "silent-port" | "expired-cert" | "slow-answer" | "status-500" | "cut-body" | "closed-body";

export type Break = {
  id: BreakId;
  step: TimedStep;
  /** On the button. */
  label: string;
  errorClass: string;
  statusCode: number | null;
  /** What happens, and why the check ends there. */
  what: string;
  /** How the time of the failed step was worked out. */
  time: string;
};

export const BREAKS: Break[] = [
  {
    id: "wrong-name",
    step: "dns",
    label: "Wrong name",
    errorClass: "DNS_NXDOMAIN",
    statusCode: null,
    what: "The name doesn't exist. The domain's name server answers with NXDOMAIN, and there is no address to connect to.",
    time: "How long this answer would take isn't known, so the recorded DNS time is used.",
  },
  {
    id: "closed-port",
    step: "tcp",
    label: "Closed port",
    errorClass: "TCP_REFUSED",
    statusCode: null,
    what: "The server is there, but no program listens on the port. It answers the first packet with a reset, and the probe knows at once.",
    time: "The refusal takes one trip there and back, so the recorded TCP time is used for it. A name with more addresses takes one trip for each.",
  },
  {
    id: "silent-port",
    step: "tcp",
    label: "Packets dropped",
    errorClass: "TCP_TIMEOUT",
    statusCode: null,
    what: "A firewall drops the first packet and sends nothing back. The probe can't tell lost from slow, so it sends the packet again and waits until the monitor's time limit.",
    time: "The check ends at the demo monitor's limit of 10 s.",
  },
  {
    id: "expired-cert",
    step: "tls",
    label: "Expired certificate",
    errorClass: "TLS_EXPIRED",
    statusCode: null,
    what: "The certificate's last day has passed. The probe refuses it, as a browser would, and never sends the request.",
    time: "The handshake gets as far as the certificate, so the recorded TLS time is used for it.",
  },
  {
    id: "slow-answer",
    step: "request",
    label: "Slow first byte",
    errorClass: "TIMEOUT_TTFB",
    statusCode: null,
    what: "The server takes the request and sends nothing back in time. The network is fine, the program behind it is stuck.",
    time: "The check ends at the demo monitor's limit of 10 s.",
  },
  {
    id: "status-500",
    step: "request",
    label: "500 answer",
    errorClass: "HTTP_5XX",
    statusCode: 500,
    what: "Every step works and the check still fails: the server answers with status 500, so the program behind it has an error. The probe reads the body first, then judges the status.",
    time: "All recorded times are kept. Only the status is changed.",
  },
  {
    id: "cut-body",
    step: "body",
    label: "Body stops",
    errorClass: "TIMEOUT_BODY",
    statusCode: 200,
    what: "The status is 200 and the first part of the page arrives, then nothing more. A check that looks only at the status would pass.",
    time: "The check ends at the demo monitor's limit of 10 s.",
  },
  {
    id: "closed-body",
    step: "body",
    label: "Body cut off",
    errorClass: "UNKNOWN_ERROR",
    statusCode: 200,
    what: "The server closes the connection before the page is complete. The probe knows, because the length it was promised or the end mark is missing. Keepalive has no error class of its own for this yet. If the connection is reset instead, it records TCP_RESET.",
    time: "All recorded times are kept.",
  },
];

export const breakOf = (id: BreakId | null) => BREAKS.find((b) => b.id === id) ?? null;

const ORDER: TimedStep[] = ["dns", "tcp", "tls", "request", "body"];
const WAITS: BreakId[] = ["silent-port", "slow-answer", "cut-body"];

/** One city's answer with this break, keeping the recorded times of the steps before it. */
function broken(r: CityResult, b: Break, timeoutMs: number): CityResult {
  const at = ORDER.indexOf(b.step);
  const dns = r.dnsMs ?? 0;
  const tcp = r.connectMs ?? 0;
  const tls = r.tlsMs ?? 0;
  const until: Partial<Record<BreakId, number>> = { "wrong-name": dns, "closed-port": dns + tcp, "expired-cert": dns + tcp + tls };
  const answered = b.step === "body" || b.id === "status-500";
  return {
    ...r,
    ok: false,
    errorClass: b.errorClass,
    errorDetail: null,
    statusCode: b.statusCode,
    connectMs: at > 1 ? r.connectMs : null,
    tlsMs: at > 2 ? r.tlsMs : null,
    ttfbMs: answered ? r.ttfbMs : null,
    totalMs: WAITS.includes(b.id) ? timeoutMs : (until[b.id] ?? r.totalMs),
    resolvedIp: at > 1 ? r.resolvedIp : null,
    // The probe keeps the certificate's date only when an answer came back.
    tlsNotAfter: answered ? r.tlsNotAfter : null,
  };
}

export type Scenario = {
  id: BreakId;
  /** The cities it happens in. */
  where: string[];
  /** How many rounds just like this one came before it. */
  earlier: number;
};

/** The recorded round as it would have gone with this break, judged by the same rule as the real one. */
export function simulate(base: Subject, sc: Scenario): Subject {
  const b = breakOf(sc.id)!;
  const { monitor, round } = base;
  const sent = Date.parse(round.dispatchedAt ?? round.scheduledAt);
  const results = round.results.map((r) => {
    if (!sc.where.includes(r.region)) return r;
    const next = broken(r, b, monitor.timeoutMs);
    // Travel and start-up stay as recorded; only the check itself is longer or shorter.
    const other = Date.parse(r.receivedAt!) - sent - (r.totalMs ?? 0);
    return { ...next, receivedAt: new Date(sent + other + (next.totalMs ?? 0)).toISOString() };
  });
  const n = round.expectedRegions.length;
  const v = decide(n, round.quorum, results.map((r) => ({ ok: r.ok, eligible: !r.late && !r.probeUnhealthy })));
  const closedAt = new Date(Math.max(...results.map((r) => Date.parse(r.receivedAt!)))).toISOString();
  const due = Date.parse(round.scheduledAt);
  const before = Array.from({ length: sc.earlier }, (_, i) => ({
    scheduledAt: new Date(due - (i + 1) * monitor.intervalS * 1000).toISOString(),
    verdict: v.verdict,
  }));
  const cfg = { failureThreshold: monitor.failureThreshold, recoveryThreshold: monitor.recoveryThreshold };
  const after = countRound(streakBefore(before.map((x) => x.verdict), cfg), cfg, v.verdict);
  const opened = after.effect === "open";
  const next: StoredRound = {
    ...round,
    results,
    closedAt,
    verdict: v.verdict,
    reporting: v.reporting,
    failures: v.failures,
    before,
    incident: opened
      ? { id: "example", status: "OPEN", firstFailureAt: before.at(-1)?.scheduledAt ?? round.scheduledAt, openedAt: closedAt, resolvedAt: null, openedHere: true, resolvedHere: false }
      : null,
    alerts: opened
      ? [{ channelType: "DISCORD", channelName: "Your channel", event: "DOWN", status: "DELIVERED", skipReason: null, queuedAt: closedAt, deliveredAt: null, attempts: 1 }]
      : [],
  };
  return { kind: "example", monitor, round: next };
}
