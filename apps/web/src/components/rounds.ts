import type { CheckPoint, LatestResult, RoundRow } from "../api/types";
import { joinCities } from "./regions";
import { VERDICT } from "./VerdictBadge";
import { utcWhen } from "./when";

/** What one city sent back in a round. Only the newest answers carry a status code and a detail. */
export type Answer = CheckPoint & Partial<Pick<LatestResult, "statusCode" | "errorDetail">>;

/** One check round: the answers that arrived, matched with the round's row once it is closed. */
export type Round = {
  /** The scheduled time in ms, which is what identifies a round. */
  t: number;
  at: string;
  expected: string[];
  answers: Record<string, Answer>;
  row: RoundRow | null;
  /** How long before it no round ran (ms), when that was unusually long. */
  gapBefore: number | null;
};

/** A round is closed by its deadline at the latest: 30 s timeout, 5 s transit, 5 s grace, and some room. */
export const SETTLE_MS = 45_000;
/** The most rounds that are loaded and drawn. */
export const MAX_ROUNDS = 120;
const NO_PROBE = "PROBE_UNAVAILABLE";

/** Minutes of checks to load: an hour, or the API's most (three hours) when an hour holds only a few rounds. */
export const checkMinutes = (intervalS: number | undefined) => (intervalS !== undefined && intervalS >= 300 ? 180 : 60);

type Sources = {
  checks: CheckPoint[];
  latest: LatestResult[];
  rows: RoundRow[];
  /** The cities the monitor uses now; a closed round knows its own. */
  regions: string[];
  intervalS: number;
  /** Nothing before this time (ms) is shown: its checks are not loaded. */
  since: number;
  /** Nothing is looked up for an IP address, but the probe reports the empty step as 0 ms. */
  noDns?: boolean;
};

/** Joins checks, the newest full results and closed rounds by scheduled time, oldest first. */
export function buildRounds({ checks, latest, rows, regions, intervalS, since, noDns = false }: Sources): Round[] {
  const answers = new Map<number, Record<string, Answer>>();
  for (const a of [...checks, ...latest] as Answer[]) {
    const t = Date.parse(a.scheduledAt);
    if (t < since) continue;
    const round = answers.get(t) ?? {};
    // A full result has everything its check has, and it comes last.
    round[a.region] = noDns ? { ...a, dnsMs: null } : a;
    answers.set(t, round);
  }
  const closed = new Map(rows.map((r) => [Date.parse(r.scheduledAt), r]));
  for (const [t, row] of closed) {
    // A row that counted answers we don't have is not a round without answers: those checks are not loaded.
    if (t >= since && row.reporting === 0 && !answers.has(t)) answers.set(t, {});
  }
  return [...answers.keys()]
    .sort((a, b) => a - b)
    .map((t, i, all) => {
      const row = closed.get(t) ?? null;
      const got = answers.get(t)!;
      const gap = i > 0 ? t - all[i - 1]! : 0;
      return {
        t,
        at: new Date(t).toISOString(),
        expected: row?.expectedRegions ?? (regions.length > 0 ? regions : Object.keys(got).sort()),
        answers: got,
        row,
        gapBefore: gap > intervalS * 2500 ? gap : null,
      };
    })
    .slice(-MAX_ROUNDS);
}

/** What a city's place in a round shows. "none" is a closed round without an answer, "out" a city that was not asked. */
export type CellState = "pass" | "fail" | "wait" | "none" | "out";

export function cellState(r: Round, code: string, open: boolean): CellState {
  if (!r.expected.includes(code)) return "out";
  const a = r.answers[code];
  if (!a) return open ? "wait" : "none";
  return a.ok ? "pass" : a.errorClass === NO_PROBE ? "none" : "fail";
}

/* ---------- numbers ---------- */

const PHASES = [
  ["dns", "dnsMs", "DNS"],
  ["connect", "connectMs", "Connect"],
  ["tls", "tlsMs", "TLS"],
  ["ttfb", "ttfbMs", "First byte"],
] as const;

export type Phase = (typeof PHASES)[number][0] | "rest";
export const PHASE_ORDER: Phase[] = ["dns", "connect", "tls", "ttfb", "rest"];
export type Segment = { phase: Phase; name: string; ms: number };

/** The phases that happened. What is left of the total is transfer time only when the first byte arrived: a TCP or TLS check has none. */
export function segments(a: Answer, restName = "Transfer"): Segment[] {
  const out: Segment[] = [];
  for (const [phase, key, name] of PHASES) {
    const ms = a[key];
    if (ms != null) out.push({ phase, name, ms });
  }
  const used = sum(out);
  if (a.totalMs != null && a.totalMs > used && a.ttfbMs != null) out.push({ phase: "rest", name: restName, ms: a.totalMs - used });
  return out;
}

export const sum = (segs: Segment[]) => segs.reduce((n, s) => n + s.ms, 0);
export const ms = (n: number) => `${n.toLocaleString("en-US")} ms`;

/** The end of a scale: the next 1, 2, 4, 6 or 8 times a power of ten. */
export function axisFor(max: number): number {
  const unit = 10 ** Math.floor(Math.log10(Math.max(10, max)));
  return ([1, 2, 4, 6, 8].find((k) => k * unit >= max) ?? 10) * unit;
}

/** The time a full-height bar stands for. A rare slow answer is cut off instead of flattening all the others. */
export function scaleOf(rounds: Round[]): { top: number; cut: boolean } {
  const all = rounds.flatMap((r) => Object.values(r.answers).flatMap((a) => (a.ok && a.totalMs != null ? [a.totalMs] : []))).sort((a, b) => a - b);
  const max = axisFor(all.at(-1) ?? 100);
  const middle = all[Math.floor(all.length / 2)] ?? 100;
  return max > 4 * axisFor(middle) ? { top: axisFor(middle * 2.5), cut: true } : { top: max, cut: false };
}

/* ---------- words ---------- */

const SHORT: Record<string, string> = {
  HTTP_5XX: "HTTP 5xx",
  HTTP_4XX: "HTTP 4xx",
  HTTP_UNEXPECTED_STATUS: "wrong status",
  TCP_REFUSED: "refused",
  TLS_EXPIRED: "expired",
  TLS_HANDSHAKE: "TLS failed",
  TLS_UNTRUSTED: "TLS failed",
  TLS_HOSTNAME: "TLS failed",
  LATENCY_EXCEEDED: "too slow",
  KEYWORD_MISSING: "text missing",
  KEYWORD_PRESENT: "text found",
  TOO_MANY_REDIRECTS: "redirects",
  BLOCKED_UNSAFE_TARGET: "blocked",
  TIMEOUT_BODY: "cut off",
};

/** What came back, in two words: "HTTP 503", "too slow", "no answer". */
export function failure(a: Pick<Answer, "errorClass" | "statusCode">): string {
  if (a.errorClass?.startsWith("HTTP_") && a.statusCode) return `HTTP ${a.statusCode}`;
  if (a.errorClass?.startsWith("DNS_")) return "DNS failed";
  // A status with an unknown error: the connection broke while the page was arriving.
  if (a.errorClass === "UNKNOWN_ERROR" && a.statusCode) return "incomplete";
  return SHORT[a.errorClass ?? ""] ?? "no answer";
}

/** The sentences of services/evaluator/internal/evaluator/diagnosis.go, so the page and the alert say the same. */
export const REASON: Record<string, string> = {
  TCP_REFUSED: "The server refuses connections: nothing is listening on that port.",
  TCP_TIMEOUT: "DNS works, but connections time out before the server answers.",
  TCP_RESET: "The connection is reset by the server or a device on the way.",
  TLS_HANDSHAKE: "DNS and TCP connect work, so the server is reachable, but the TLS handshake fails.",
  TLS_EXPIRED: "The TLS certificate has expired, so browsers refuse the site.",
  TLS_UNTRUSTED: "The TLS certificate isn't trusted by browsers.",
  TLS_HOSTNAME: "The TLS certificate doesn't match the host name.",
  HTTP_5XX: "The server answers, but with 5xx errors: the application is failing.",
  HTTP_4XX: "The server answers with a status the monitor doesn't expect.",
  HTTP_UNEXPECTED_STATUS: "The server answers with a status the monitor doesn't expect.",
  TIMEOUT_TTFB: "The server accepts the connection but doesn't answer in time.",
  TIMEOUT_BODY: "The server starts answering but the body doesn't finish in time.",
  LATENCY_EXCEEDED: "It answers correctly, but slower than the monitor's limit.",
  KEYWORD_MISSING: "The page loads, but the expected text is missing.",
  KEYWORD_PRESENT: "The page loads, but it contains text it shouldn't.",
};

const reasonFor = (cls: string | null) => (cls?.startsWith("DNS_") ? "DNS lookups fail, so clients can't find the server." : REASON[cls ?? ""]);

const COUNT = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight"];
const allOf = (n: number, names: string[]) => (n === 1 ? names[0]! : n === 2 ? "Both cities" : `All ${COUNT[n] ?? n} cities`);

type City = (code: string) => string;

/** The verdict in a sentence or three: who failed, why, and what the verdict means. */
export function explain(r: Round, open: boolean, city: City, failureThreshold: number): string {
  const names = (state: CellState) => r.expected.filter((c) => cellState(r, c, open) === state).map(city);
  const failed = names("fail");
  const passed = names("pass");
  const silent = names("none");
  const n = r.expected.length;

  if (open) {
    const waiting = names("wait");
    if (waiting.length === 0) return "All cities have answered. Waiting for the verdict.";
    return `${failed.length > 0 ? `${joinCities(failed)} failed. ` : ""}Waiting for ${joinCities(waiting)}.`;
  }
  const verdict = r.row?.verdict;
  if (!r.row || !verdict) return "This page has no verdict for this round.";

  const out: string[] = [];
  if (verdict === "UNKNOWN") out.push("Too few cities answered to decide, so this round changes nothing.");
  else if (verdict === "UP") out.push(passed.length === 0 ? "" : `${passed.length === n ? allOf(n, passed) : joinCities(passed)} reached it.`);
  else {
    out.push(failed.length === 0 ? "" : `${failed.length === n ? allOf(n, failed) : joinCities(failed)} failed${passed.length > 0 ? `, ${joinCities(passed)} passed` : ""}.`);
    const classes = [...new Set(r.expected.filter((c) => cellState(r, c, false) === "fail").map((c) => r.answers[c]!.errorClass))];
    out.push(...classes.map((c) => reasonFor(c) ?? ""));
    const { quorum } = r.row;
    if (verdict === "DEGRADED") out.push(`It takes ${quorum} failures to count as down, so this opens no incident.`);
    else out.push(failureThreshold > 1 ? `An incident opens after ${failureThreshold} rounds like this in a row.` : "One round like this opens an incident.");
  }
  if (silent.length > 0) out.push(`${joinCities(silent)} sent no answer, so ${silent.length === 1 ? "it has no vote" : "they have no vote"}.`);
  const uncounted = failed.length + passed.length - r.row.reporting;
  if (uncounted > 0) out.push(`${uncounted === 1 ? "One answer" : `${uncounted} answers`} did not count, because it was late or our check failed to run.`);
  return out.filter(Boolean).join(" ");
}

/** The scrubber's value in words: "08:14:40 UTC, Down, 3 of 3 failed". */
export function roundText(r: Round, open: boolean): string {
  const when = `${utcWhen(r.at)} UTC`;
  const states = r.expected.map((c) => cellState(r, c, open));
  const count = (s: CellState) => states.filter((x) => x === s).length;
  const failed = `${count("fail")} of ${r.expected.length} failed`;
  if (open) return `${when}, not finished, ${r.expected.length - count("wait")} of ${r.expected.length} answered`;
  const silent = count("none");
  return `${when}, ${r.row?.verdict ? VERDICT[r.row.verdict] : "No verdict"}, ${failed}${silent > 0 ? `, ${silent} without an answer` : ""}`;
}

