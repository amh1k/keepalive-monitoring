import type { IncidentAlert, IncidentDetail, RoundRow } from "../api/types";
import { CAUSE, cronCause, sentence } from "./cron";
import type { PathChannel, PathIncident, PathModel, PathRound } from "./AlertPath";
import { formatDuration, utcTime } from "./StatusCell";

export const CHANNEL_TYPE: Record<string, string> = { DISCORD: "Discord", SLACK: "Slack", EMAIL: "Email", WEBHOOK: "Webhook" };

const ORDINAL = ["", "First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth", "Ninth", "Tenth"];

/** Why the notifier marked a message as done without sending it (apps/api/src/notifier/loop.ts). */
const SKIPPED: Record<string, string> = {
  "channel disabled": "The channel is switched off.",
  "email not verified": "The address is not confirmed.",
  "already recovered": "It had already recovered.",
};

const ms = (iso: string) => Date.parse(iso);

/**
 * The rounds with a say, oldest first, up to the one that caused what happened at `at`: a round and its event are
 * written together, so that is the round that finished closest to it. An Unknown round counts for nothing.
 */
function decidedBy(rounds: RoundRow[], at: string): RoundRow[] {
  const end = (r: RoundRow) => ms(r.closedAt ?? r.scheduledAt);
  const away = (r: RoundRow) => Math.abs(end(r) - ms(at));
  const voted = rounds.filter((r) => r.verdict && r.verdict !== "UNKNOWN");
  if (voted.length === 0) return [];
  const cause = voted.reduce((a, b) => (away(b) < away(a) ? b : a));
  return voted.filter((r) => end(r) <= end(cause)).sort((a, b) => ms(a.scheduledAt) - ms(b.scheduledAt));
}

const nth = (n: number) => `${ORDINAL[n] ?? `${n}th`} in a row`;
const FIRST = { missed: "Missed run", failed: "Failed run" } as const;
const first = (inc: IncidentDetail): PathRound => {
  const cause = cronCause(inc);
  return { label: cause ? FIRST[cause] : "First failed round", time: utcTime(inc.firstFailureAt), look: "fail" };
};

/**
 * The bad rounds that opened an incident: the first, and the one that reached the monitor's threshold. The incident
 * only knows the first, so without the monitor's rounds that is all this returns.
 */
function badRounds(inc: IncidentDetail, rounds: RoundRow[]): PathRound[] {
  const streak = decidedBy(rounds, inc.openedAt).filter((r) => ms(r.scheduledAt) >= ms(inc.firstFailureAt));
  const complete = streak.length > 1 && ms(streak[0]!.scheduledAt) === ms(inc.firstFailureAt) && streak.every((r) => r.verdict === "DOWN");
  if (!complete) return [first(inc)];
  return [first(inc), { label: nth(streak.length), time: utcTime(streak.at(-1)!.scheduledAt), look: "fail" }];
}

/** The rounds that closed it: the first after Down, and the one that reached the threshold. Null when not loaded. */
function goodRounds(rounds: RoundRow[], resolvedAt: string, cron: boolean): PathRound[] | null {
  const before = decidedBy(rounds, resolvedAt);
  const down = before.map((r) => r.verdict).lastIndexOf("DOWN");
  const streak = before.slice(down + 1);
  if (down < 0 || streak.length === 0) return null;
  const look = (r: RoundRow) => (r.verdict === "DEGRADED" ? "deg" : "ok");
  const label = cron ? "Successful run" : streak[0]!.verdict === "DEGRADED" ? "First round not Down" : "First good round";
  const start: PathRound = { label, time: utcTime(streak[0]!.scheduledAt), look: look(streak[0]!) };
  if (streak.length === 1) return [start];
  return [start, { label: nth(streak.length), time: utcTime(streak.at(-1)!.scheduledAt), look: look(streak.at(-1)!) }];
}

function channelOf(a: IncidentAlert): PathChannel {
  const base = { id: a.channelId, name: a.channelName, type: CHANNEL_TYPE[a.channelType] ?? a.channelType, message: a.id, recovered: a.event === "RECOVERED" };
  const skipped = a.status === "DELIVERED" && a.lastError?.startsWith("skipped: ") ? a.lastError.slice(9) : null;
  if (skipped) return { ...base, status: "idle", label: "not sent", note: SKIPPED[skipped] ?? skipped };
  const error = a.lastError ?? undefined;
  switch (a.status) {
    case "DELIVERED": {
      // For email, what answered is the mail service, not the inbox.
      const verb = a.channelType === "EMAIL" ? "sent" : "delivered";
      const label = `${verb}${a.deliveredAt ? ` at ${utcTime(a.deliveredAt)}` : ""}${a.attempts > 1 ? ` on try ${a.attempts}` : ""}`;
      return { ...base, status: "delivered", label };
    }
    case "FAILED":
      return { ...base, status: "failed", label: a.attempts > 1 ? `gave up after ${a.attempts} tries` : "not delivered", note: error };
    case "SENDING":
      return { ...base, status: "sending", label: a.attempts > 1 ? `sending, try ${a.attempts}` : "sending" };
    default:
      return error ? { ...base, status: "failed", label: "will try again", note: error } : { ...base, status: "waiting", label: "queued" };
  }
}

function incidentOf(inc: IncidentDetail): PathIncident {
  const cls = inc.errorClass;
  const cause = cronCause(inc);
  if (inc.status === "RESOLVED") {
    const after = inc.durationMs != null ? `Recovered after ${formatDuration(inc.durationMs)}.` : "Recovered.";
    return { status: "resolved", text: `${after}${cause ? ` It opened because ${CAUSE[cause]}.` : cls ? ` It was failing with ${cls}.` : ""}` };
  }
  if (inc.status === "ACKNOWLEDGED") {
    return { status: "acknowledged", text: `Acknowledged${inc.acknowledgedAt ? ` since ${utcTime(inc.acknowledgedAt)}` : ""}. ${cause ? "Its runs are still judged" : "Checks continue"}.` };
  }
  if (cause) return { status: "open", text: `Opened at ${utcTime(inc.openedAt)}. ${sentence(CAUSE[cause])}. It closes by itself when the job pings again.` };
  return { status: "open", text: `Opened at ${utcTime(inc.openedAt)}${cls ? ` with ${cls}` : ""}. It closes by itself when the checks pass again.` };
}

/** An incident as the alert path shows it. Once it is resolved, the channels are about the Recovered message. */
export function incidentPath(inc: IncidentDetail, rounds: RoundRow[] | undefined): PathModel & { rounds: PathRound[] } {
  const recovered = inc.status === "RESOLVED";
  const event = recovered ? "RECOVERED" : "DOWN";
  const byChannel = new Map<string, IncidentAlert>();
  // Oldest first: the newest message of the event wins, and a channel keeps its place.
  for (const a of inc.alerts) if (!byChannel.has(a.channelId) || a.event === event) byChannel.set(a.channelId, a);
  const channels = [...byChannel.values()].map((a): PathChannel =>
    a.event === event
      ? channelOf(a)
      : { id: a.channelId, name: a.channelName, type: CHANNEL_TYPE[a.channelType] ?? a.channelType, status: "idle", label: `no ${recovered ? "Recovered" : "Down"} message` },
  );
  return {
    id: inc.id,
    rounds: (recovered && inc.resolvedAt && rounds && goodRounds(rounds, inc.resolvedAt, cronCause(inc) !== null)) || badRounds(inc, rounds ?? []),
    incident: incidentOf(inc),
    channels,
    caption: recovered ? "Recovered message" : "Down message",
  };
}
