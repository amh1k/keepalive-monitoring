import { skipped } from "../api/skipped";
import type { DemoFeedRow, DemoRound, DemoState } from "../api/types";
import type { PathChannel, PathIncident, PathModel, PathRound } from "../components/AlertPath";
import { sentence } from "../components/cron";
import { joinCities } from "../components/regions";
import { formatDuration, utcTime } from "../components/StatusCell";
import { CITY } from "./scenarios";

const ms = (iso: string) => Date.parse(iso);
/** The incident and its message are written in one transaction; this only forgives rounding. */
const SLACK_MS = 1000;

/** The rounds that opened or closed each incident, kept because the API sends only the newest eight. */
export type SeenRounds = Record<string, PathRound[]>;

const BAD = ["First failed round", "Second in a row"];
const GOOD = ["First good round", "Second in a row"];
const LOOK: Record<string, PathRound["look"]> = { DOWN: "fail", DEGRADED: "deg", UP: "ok" };

const isDown = (r: DemoRound) => r.verdict === "DOWN";

/** The first two rounds of the last unbroken run of bad (or good) ones. The demo needs two of each. */
function run(rounds: DemoRound[], bad: boolean): PathRound[] {
  let start = rounds.length;
  while (start > 0 && isDown(rounds[start - 1]!) === bad) start--;
  return rounds.slice(start, start + 2).map((r, i) => ({ label: (bad ? BAD : GOOD)[i]!, time: utcTime(r.scheduledAt), look: LOOK[r.verdict!] ?? "none" }));
}

const padded = (rounds: PathRound[]): PathRound[] =>
  BAD.map((label, i) => rounds[i] ?? { label, time: "waiting", look: "none" });

/** Keeps a pair of rounds the first time both are there. */
function remember(seen: SeenRounds, key: string, now: PathRound[], look: PathRound["look"], labels: string[]): PathRound[] {
  if (!seen[key] && now.length === 2) seen[key] = now;
  // The page was opened long after they ran: two there were, but when is not known here.
  return seen[key] ?? labels.map((label) => ({ label, time: "earlier", look }));
}

function channel(row: DemoFeedRow | undefined, open: boolean): PathChannel {
  const base = { id: "demo-feed", name: "Demo feed", type: "The list below this panel" };
  if (!open) return { ...base, status: "idle", label: "not needed" };
  if (!row) return { ...base, status: "waiting", label: "queued" };
  const c = { ...base, message: row.id, recovered: row.event === "RECOVERED" };
  const skip = skipped(row);
  if (skip) return { ...c, status: "idle", label: "not sent", note: skip.why ? `${sentence(skip.why)}.` : undefined };
  switch (row.status) {
    case "DELIVERED":
      return { ...c, status: "delivered", label: row.deliveredAt ? `delivered in ${formatDuration(ms(row.deliveredAt) - ms(row.createdAt))}` : "delivered" };
    case "FAILED":
      return { ...c, status: "failed", label: "not delivered" };
    case "SENDING":
      return { ...c, status: "sending", label: "sending" };
    default:
      return { ...c, status: "waiting", label: "queued" };
  }
}

/** Why there is no incident, by the newest round since the switch was pressed. */
function quiet(rounds: DemoRound[], since: number, streak: number): string {
  if (streak > 0) return "One failed round. An incident opens if the next one fails too.";
  const last = rounds.filter((r) => ms(r.scheduledAt) >= since).at(-1);
  if (last?.verdict === "DEGRADED") {
    const failed = Object.entries(last.regions).filter(([, c]) => !c.ok).map(([code]) => CITY[code] ?? code);
    return `${failed.length > 0 ? `Only ${joinCities(failed)} failed` : "One city failed"}. The round is Degraded, so no incident opens.`;
  }
  return "An incident opens after two failed rounds in a row.";
}

/** The demo as the alert path shows it. */
export function demoPath(demo: DemoState, seen: SeenRounds = {}): PathModel {
  const rounds = demo.rounds
    .filter((r) => r.verdict && r.verdict !== "UNKNOWN")
    .sort((a, b) => ms(a.scheduledAt) - ms(b.scheduledAt));
  const inc = demo.incident;
  // A bad round after the recovery starts the next story.
  const over = inc?.resolvedAt != null && rounds.some((r) => isDown(r) && ms(r.scheduledAt) > ms(inc.resolvedAt!));

  if (!inc || over) {
    const bad = run(rounds, true);
    return {
      id: null,
      rounds: padded(bad),
      incident: { status: "none", text: quiet(rounds, ms(demo.modeSince), bad.length) },
      channels: [channel(undefined, false)],
    };
  }

  const at = inc.resolvedAt ?? inc.openedAt;
  const recovered = inc.resolvedAt != null;
  const pair = run(rounds.filter((r) => ms(r.scheduledAt) <= ms(at)), !recovered);
  const row = demo.feed.find((f) => f.event === (recovered ? "RECOVERED" : "DOWN") && ms(f.createdAt) >= ms(at) - SLACK_MS);
  const incident: PathIncident = recovered
    ? { status: "resolved", text: `Recovered after ${formatDuration(ms(inc.resolvedAt!) - ms(inc.openedAt))}.` }
    : { status: inc.status === "ACKNOWLEDGED" ? "acknowledged" : "open", text: inc.summary ?? "The check failed in every city that reported." };
  return {
    id: inc.id,
    rounds: recovered
      ? remember(seen, `${inc.id} closed`, pair, "ok", GOOD)
      : remember(seen, `${inc.id} opened`, pair, "fail", BAD),
    incident,
    channels: [channel(row, true)],
    caption: recovered ? "Recovered message" : "Down message",
  };
}
