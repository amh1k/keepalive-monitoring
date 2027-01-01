/** The words of the player: what each step is, and what this round's numbers say about it. */
import { failure, ms, REASON } from "../components/rounds";
import { joinCities } from "../components/regions";
import { utcWhen } from "../components/when";
import { formatSeconds, type Lane, NO_PROBE, outerOf, segOf, type StepId, STEPS, stepState, type Subject, TIMED, type TimedStep } from "./round";
import { streakBefore } from "./rule";

/** The name on the strip, the heading, and what the step is for. */
export const STEP: Record<StepId, { short: string; title: string; lead: string }> = {
  due: {
    short: "Due",
    title: "The check is due",
    lead: "A monitor is checked on a fixed schedule. Each due time is one round: one check from every city, and one verdict.",
  },
  batch: {
    short: "Batch",
    title: "It waits for the next batch",
    lead: "Every 20 seconds, all checks that have come due leave together, up to 50 in one call to a city. Fewer calls keep the cost low. The price is a wait of up to 20 seconds.",
  },
  cities: {
    short: "Cities",
    title: "Every city gets the check",
    lead: "A small program of ours, the probe, runs in each city. It gets a signed list of checks and runs them at the same time. One city alone can't tell a broken site from a broken path to it.",
  },
  dns: {
    short: "DNS",
    title: "The name becomes an address",
    lead: "Computers find each other by number, the IP address. DNS, the Domain Name System, is the directory that turns a name into one. Nothing can be sent to the site before this is answered.",
  },
  tcp: {
    short: "TCP",
    title: "A connection opens",
    lead: "TCP turns single packets, which can get lost or arrive out of order, into one reliable stream. It starts with a greeting in three parts. The probe can go on after one trip there and back.",
  },
  tls: {
    short: "TLS",
    title: "The server proves its name",
    lead: "TLS agrees on secret keys and checks the server's certificate. After it, nobody between the two ends can read what is sent, or change it unnoticed. If a network such as Cloudflare stands in front of the site, that network is the other end.",
  },
  request: {
    short: "First byte",
    title: "The request goes out, the answer starts",
    lead: "Only now does the probe ask for the page. The time to the first byte is one more trip there and back, plus the time the server needs to prepare the answer.",
  },
  body: {
    short: "Body",
    title: "The rest of the answer arrives",
    lead: "The status and headers came first. The body is the page itself, sent in as many packets as it needs. The probe reads up to 1 MiB of it.",
  },
  answers: {
    short: "Answers",
    title: "The answers come back",
    lead: "Each city returns what it measured. The round closes when the last city has answered, or when Keepalive stops waiting, so a silent city can't hold it open.",
  },
  vote: {
    short: "Vote",
    title: "The cities vote",
    lead: "Each answer that arrived in time is one vote: passed or failed. The number of failures decides the verdict.",
  },
  streak: {
    short: "Streak",
    title: "Failed rounds are counted",
    lead: "One Down round doesn't open an incident. Two in a row do, unless the monitor is set to another number.",
  },
  alert: {
    short: "Alert",
    title: "The alert is saved, then sent",
    lead: "The incident and its alerts are written to the database in one transaction: both are saved, or neither. Another program then sends the alerts. If it stops halfway, the saved alert is still there to send.",
  },
};

const secs = (n: number) => formatSeconds(n);
type City = (code: string) => string;

/** One line of measurement next to a step. */
export type Fact = {
  label: string;
  value: string;
  region?: string;
  /** The lanes above say the same, so it is left out where all of them are in view. */
  repeats?: boolean;
};

const DID: Record<TimedStep, string> = { dns: "DNS took", tcp: "TCP connected in", tls: "TLS took", request: "The first byte came after", body: "The body took" };
const FAILED: Record<TimedStep, string> = { dns: "DNS failed", tcp: "The connection failed", tls: "TLS failed", request: "The answer failed", body: "The check failed at the body" };

/** What the numbers of this round say about a step, one line per city or per time. */
export function factsOf(s: Subject, step: StepId, lanes: Lane[], city: City): Fact[] {
  const { round, monitor } = s;
  const outer = outerOf(s);
  switch (step) {
    case "due":
      return [
        { label: "Due", value: `${utcWhen(round.scheduledAt)} UTC` },
        { label: "Every", value: `${monitor.intervalS.toLocaleString("en-US")} s` },
      ];
    case "batch":
      return outer ? [{ label: "Waited", value: secs(outer.wait) }] : [];
    case "cities": {
      const odd = lanes.filter((l) => l.state === "none" || l.state === "out");
      return odd.map((l) => ({ label: city(l.region), value: l.state === "none" ? "no answer" : "probe not available", region: l.region }));
    }
    case "answers":
      return outer ? outer.arrivals.map((a) => ({ label: city(a.region), value: `after ${secs(a.ms)}`, region: a.region })) : [];
    case "vote":
      return lanes.some((l) => !counts(l)) ? lanes.map((l) => ({ label: city(l.region), value: voteWord(l), region: l.region })) : [];
    case "streak":
      return round.incident?.openedHere || round.incident?.resolvedHere ? [{ label: round.incident.openedHere ? "Opened" : "Resolved", value: s.kind === "example" ? "with this round" : `${utcWhen(round.incident.openedHere ? round.incident.openedAt : (round.incident.resolvedAt ?? round.incident.openedAt))} UTC` }] : [];
    case "alert":
      return round.alerts.map((a) => ({ label: a.channelName, value: alertWord(a) }));
    default: {
      // No city has this step: the reason stands on its own.
      if (lanes.every((l) => !segOf(l, step))) return [];
      // One certificate for every city is one fact.
      const ends = lanes.map((l) => (step === "tls" && l.failedAt !== "tls" ? l.result?.tlsNotAfter : null));
      if (ends[0] && ends.every((e) => e === ends[0])) return [{ label: "Certificate", value: `valid until ${day(ends[0])}` }];
      return lanes.map((l) => {
        const more = segOf(l, step) ? extra(l, step) : "";
        return { label: city(l.region), value: more || cityValue(l, step), region: l.region, repeats: more === "" };
      });
    }
  }
}

/** What became of one alert, with the time from saving it to its delivery when both are stored. */
function alertWord(a: Subject["round"]["alerts"][number]): string {
  if (a.status === "DELIVERED") return a.queuedAt && a.deliveredAt ? `delivered after ${secs(Math.max(0, Date.parse(a.deliveredAt) - Date.parse(a.queuedAt)))}` : "delivered";
  return { PENDING: "waiting", SENDING: "being sent", FAILED: `failed after ${a.attempts} ${a.attempts === 1 ? "try" : "tries"}`, SKIPPED: "not sent" }[a.status] ?? a.status.toLowerCase();
}

/** Whether an answer counts: late ones, and those of a probe with network trouble of its own, don't. */
export const counts = (l: Lane) => l.result !== null && l.result.errorClass !== NO_PROBE && l.state !== "out" && !l.result.late && !l.result.probeUnhealthy;
export function voteWord(l: Lane): string {
  if (l.state === "none" || l.state === "out") return "no vote";
  if (l.result!.late) return "too late, no vote";
  if (l.result!.probeUnhealthy) return "probe trouble, no vote";
  return l.state === "pass" ? "passed" : "failed";
}

/** "16 March 2027": always with the year, since certificates run past the end of one. */
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** What a step left behind besides its time. */
function extra(l: Lane, step: TimedStep): string {
  const r = l.result!;
  if (l.failedAt === step && r.ttfbMs === null) return "";
  if (step === "dns") return r.resolvedIp ?? "";
  if (step === "tls") return r.tlsNotAfter ? `valid until ${day(r.tlsNotAfter)}` : "";
  if (step === "request") return r.statusCode ? `status ${r.statusCode}` : "";
  return "";
}

function cityValue(l: Lane, step: TimedStep): string {
  const seg = segOf(l, step);
  if (l.failedAt === step && l.result) return `${failure(l.result)}, ${ms(seg?.ms ?? 0)}`;
  if (seg) return ms(seg.ms);
  return l.state === "none" ? "no answer" : l.state === "out" ? "no check" : "not reached";
}

function failureText(lanes: Lane[], step: StepId, city: City): string {
  const failed = lanes.filter((l) => l.failedAt === step && l.result);
  return [...new Set(failed.map((l) => l.result!.errorClass ?? ""))].map((c) => {
    const where = failed.filter((l) => (l.result!.errorClass ?? "") === c);
    return `${joinCities(where.map((l) => city(l.region)))}: ${failure(where[0]!.result!)}. ${c === "DNS_NXDOMAIN" ? "The name doesn't exist." : (REASON[c] ?? "")}`.trim();
  }).join(" ");
}

/** The sentence under the numbers: what is worth noticing about them. Only what follows from the record. */
export function noteOf(s: Subject, step: StepId, lanes: Lane[], city: City): string {
  const { round, monitor } = s;
  const outer = outerOf(s);
  const recorded = s.kind !== "own";
  const ok = lanes.filter((l) => segOf(l, step) && l.failedAt !== step);
  // A worked example explains its failure beside the button that caused it.
  if (s.kind === "own" && lanes.some((l) => l.failedAt === step)) return failureText(lanes, step, city);
  switch (step) {
    case "batch":
      if (!outer) return "";
      if (outer.wait > 0) return "";
      return s.kind === "own"
        ? "This round was sent at once, without waiting for a batch. That happens for the first check of a new monitor, and after a change to the demo."
        : round.before.length > 0
        ? "The recorded round was the first check of a new monitor, so it was sent at once. A second round would wait for a batch."
        : "This round was sent at once: it was the first check of a new monitor, and those don't wait for a batch.";
    case "dns":
      if (lanes.some((l) => l.failedAt === "dns" && l.total > (segOf(l, "dns")?.ms ?? 0))) return "The check took longer than this lookup. The rest went to the requests before a redirect, which aren't recorded one by one.";
      if (ok.some((l) => segOf(l, "dns")?.ms === 0)) return "0 ms means less than one millisecond. That is too short for a long search, so the answer was most likely stored close to the probe.";
      return "";
    case "tcp":
      if (recorded && ok.length === lanes.length) {
        const all = ok.map((l) => segOf(l, step)!.ms);
        return `The three cities are far apart, yet all connect in ${Math.min(...all)} to ${Math.max(...all)} ms. The address belongs to Cloudflare, which answers from many places, usually one not far from each city. So this is the time to Cloudflare, and says nothing about how far away our server is.`;
      }
      if (recorded) return "";
      return "If the site is behind a network such as Cloudflare, the connection ends at a server of that network near the city. The time then says nothing about the distance to your own server.";
    case "tls": {
      if (ok.length === 0) return "";
      const slowest = ok.reduce((a, b) => (segOf(a, "tls")!.ms > segOf(b, "tls")!.ms ? a : b));
      const tcp = segOf(slowest, "tcp")?.ms;
      const own = segOf(slowest, "tls")!.ms;
      return tcp && own > tcp * 1.5
        ? `${city(slowest.region)} needed ${ms(own)}, longer than its ${ms(tcp)} for one trip. The rest can be a second trip, which TLS 1.2 needs, work on both sides, or waiting. Which of them isn't recorded.`
        : "";
    }
    case "request":
      return ok.length > 0 && recorded
        ? "Cloudflare passes the request on to our server and waits for its answer. The distance that TCP didn't show is in this step."
        : "";
    case "body":
      return monitor.followRedirects
        ? "This is the total minus the other steps. When a site redirects, the steps show only the last request, and the earlier ones are in here."
        : "This is the total minus the other steps. Its size isn't recorded.";
    case "answers": {
      if (!outer || outer.arrivals.length === 0) return "";
      if (round.closeReason === "DEADLINE") return `The round closed at its deadline, ${secs(outer.deadline)} after it was sent, because not every city had answered.`;
      const last = outer.arrivals.reduce((a, b) => (a.ms > b.ms ? a : b));
      return `${city(last.region)} was last. Each time is longer than the check itself: it includes the way to the city and back, starting the probe, and waiting for the slowest check in the same call. How that divides isn't recorded.`;
    }
    case "vote":
      return verdictRule(round);
    case "streak":
      return streakText(s);
    case "alert":
      return alertText(s);
    default:
      return "";
  }
}

export const verdictRule = (round: Subject["round"]): string => {
  const { verdict, failures, quorum, reporting, expectedRegions } = round;
  const n = expectedRegions.length;
  if (verdict === null) return "The round is still open.";
  if (verdict === "UNKNOWN") return `Only ${reporting} of ${n} votes came in. That is too few to decide, so the round is Unknown and changes nothing.`;
  if (verdict === "UP") return `No city failed, so the round is Up. ${quorum === 1 ? "One failure makes" : `${quorum} failures make`} it Down.`;
  if (verdict === "DEGRADED") return `${failures} failed and it takes ${quorum}, so the round is Degraded. No incident opens.`;
  return `${failures} failed and it takes ${quorum}, so the round is Down.`;
};

/** How many Down rounds in a row this round makes, and whether an incident was open before it. */
export function streakOf(s: Subject) {
  const { monitor, round } = s;
  const cfg = { failureThreshold: monitor.failureThreshold, recoveryThreshold: monitor.recoveryThreshold };
  const was = streakBefore(round.before.map((b) => b.verdict), cfg);
  const down = round.verdict === "DOWN" ? was.down + 1 : round.verdict === "UNKNOWN" || round.verdict === null ? was.down : 0;
  return { was, down, need: monitor.failureThreshold };
}

export function streakText(s: Subject): string {
  const { verdict, incident } = s.round;
  const { down, need } = streakOf(s);
  if (verdict === null) return "The round has no verdict yet.";
  if (incident?.openedHere) return `${down} Down ${down === 1 ? "round" : "rounds"} in a row, and it takes ${need}. The incident opened with this round.`;
  if (incident?.resolvedHere) return `${s.monitor.recoveryThreshold} rounds in a row that are not Down. The incident was resolved with this round.`;
  if (incident && verdict === "DOWN") return "An incident is already open, so this round doesn't open another.";
  if (incident) return "An incident is open. It is resolved after enough rounds in a row that are not Down.";
  if (verdict === "DOWN") return `Down round ${Math.min(down, need)} of ${need} in a row. No incident yet.`;
  if (verdict === "UNKNOWN") return "An Unknown round doesn't change the count.";
  return `Not reached: the round is ${verdict === "UP" ? "Up" : "Degraded"}, and only Down rounds count. ${need === 1 ? "One Down round opens" : `${need} Down rounds in a row open`} an incident.`;
}

export function alertText(s: Subject): string {
  const { incident, alerts } = s.round;
  if (!incident?.openedHere && !incident?.resolvedHere) return incident ? "Not reached: an alert is sent when an incident opens and when it is resolved, and this round did neither." : "Not reached: no incident opened, so there is nothing to send.";
  if (alerts.length === 0) return "No alert is stored for it. Either the monitor had no alert channel, or the alert was skipped: those are kept for 7 days.";
  const done = alerts.filter((a) => a.status === "DELIVERED").length;
  return `${alerts.length === 1 ? "One alert was" : `${alerts.length} alerts were`} saved with the incident, and ${done} of ${alerts.length} delivered.`;
}

/** The whole round in twelve sentences. */
export function sentences(s: Subject, lanes: Lane[], city: City): { step: StepId; text: string }[] {
  const outer = outerOf(s);
  return STEPS.map((step) => {
    if (step === "due") return { step, text: `The round was due at ${utcWhen(s.round.scheduledAt)} UTC.` };
    if (step === "vote") return { step, text: verdictRule(s.round) };
    if (step === "streak") return { step, text: streakText(s) };
    if (step === "alert") return { step, text: alertText(s) };
    const states = lanes.map((l) => stepState(s, step, l));
    if (step === "batch") return { step, text: outer ? `It waited ${secs(outer.wait)} for a batch.` : "It was not sent." };
    if (step === "cities") return { step, text: `It went to ${joinCities(lanes.map((l) => city(l.region)))}.` };
    if (step === "answers") return { step, text: noteOf(s, step, lanes, city) || "No answers are recorded." };
    if (!(TIMED as readonly string[]).includes(step)) return { step, text: "" };
    const t = step as TimedStep;
    const parts: string[] = [];
    const good = lanes.filter((_, i) => states[i]!.is === "done");
    if (good.length > 0) parts.push(`${DID[t]} ${joinCities(good.map((l) => `${ms(segOf(l, t)!.ms)} from ${city(l.region)}`))}.`);
    for (const l of lanes.filter((_, i) => states[i]!.is === "failed")) parts.push(`${FAILED[t]} from ${city(l.region)} after ${ms(segOf(l, t)?.ms ?? 0)}: ${l.result!.errorClass}.`);
    const skipped = lanes.filter((_, i) => states[i]!.is === "skipped");
    if (skipped.length > 0) {
      const why = states[lanes.indexOf(skipped[0]!)] as { why: string };
      parts.push(skipped.length === lanes.length ? `${STEP[t].short}: ${why.why}` : `${joinCities(skipped.map((l) => city(l.region)))} did not get this far.`);
    }
    return { step, text: parts.join(" ") };
  });
}
