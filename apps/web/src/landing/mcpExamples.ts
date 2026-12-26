/**
 * The questions of the MCP exhibit. `answer` is exactly what the tool returns for `args`: the unit test compares it with
 * the schemas in apps/api/src/mcp/views.ts, and the exhibit prints it from here.
 */

export type Tone = "fact" | "bad" | "good";
/** One line of the written answer, and the fields it comes from, as paths into `answer`. */
export type Phrase = {
  text: string;
  from: string[];
  tone?: Tone;
  /** The part of a long field that was used. */
  quote?: string;
  /** A number shown beside the words. */
  aside?: string;
};
export type Example = {
  tab: string;
  question: string;
  tool: string;
  args: Record<string, unknown>;
  answer: Record<string, unknown>;
  phrases: Phrase[];
  /** Fields printed on the line of the one before them. */
  joined: string[];
  /** Lists printed as their number of entries only. */
  folded: string[];
};

const MONITOR = "6f1d2a80-3c47-4e0b-9b52-0d7f4a1c8e35";
const INCIDENT = "b84c07e9-51d2-4f6a-8a3e-92c1f05d7b46";
const DEPLOY = "2e9a6c13-7b08-4d95-a1f4-c35b80e6d271";

const DEPLOYED = "2026-12-08T14:02:31.418Z";
const FAILED = "2026-12-08T14:06:12.000Z";
const OPENED = "2026-12-08T14:07:13.862Z";
const RESOLVED = "2026-12-08T14:21:13.704Z";

const DEPLOY_TEXT = "checkout v2.31.0 was deployed 4 minutes before the first failure and may be related.";
/** As the evaluator writes it (services/evaluator/internal/evaluator/diagnosis.go and deploys.go). */
const SUMMARY =
  `Failing from 2 of 3 regions (fra, iad) with HTTP_5XX. The server answers, but with 5xx errors: the application is failing. ${DEPLOY_TEXT}`;

const INCIDENT_SUMMARY = {
  id: INCIDENT,
  monitorId: MONITOR,
  monitorName: "Shop checkout",
  status: "RESOLVED",
  firstFailureAt: FAILED,
  openedAt: OPENED,
  acknowledgedAt: null,
  resolvedAt: RESOLVED,
  errorClass: "HTTP_5XX",
  failingRegions: ["fra", "iad"],
  summary: SUMMARY,
  timeToDetectMs: 61_862,
  durationMs: 839_842,
};

const delivered = (event: "DOWN" | "RECOVERED", at: string) => ({
  at, kind: "ALERT_DELIVERED", actor: "system", channelType: "SLACK", event, attempts: 1, httpStatus: 200,
});
const alert = (event: "DOWN" | "RECOVERED", at: string) => ({
  channelType: "SLACK", event, status: "DELIVERED", skipReason: null, attempts: 1, error: null, deliveredAt: at,
});
const ALERTED = "2026-12-08T14:07:14.391Z";
const RECOVERED = "2026-12-08T14:21:14.217Z";

export const EXAMPLES: Example[] = [
  {
    tab: "Down now",
    question: "Which of my monitors are down, and why?",
    tool: "list_monitors",
    args: { status: "DOWN" },
    answer: {
      monitors: [
        {
          id: MONITOR,
          name: "Shop checkout",
          type: "HTTP",
          target: "https://shop.example.com/checkout",
          status: "DOWN",
          statusSince: FAILED,
          lastCheckAt: "2026-12-08T14:09:12.000Z",
          regions: [
            { region: "fra", ok: false, ms: 241 },
            { region: "iad", ok: false, ms: 118 },
            { region: "sin", ok: true, ms: 236 },
          ],
          openIncident: { id: INCIDENT, status: "OPEN", openedAt: OPENED, errorClass: "HTTP_5XX", summary: SUMMARY },
        },
      ],
      total: 1,
      truncated: false,
    },
    phrases: [
      { text: "Shop checkout is down", from: ["monitors.0.name", "monitors.0.status"], tone: "bad" },
      { text: "since 14:06 UTC.", from: ["monitors.0.statusSince"] },
      { text: "Frankfurt and", from: ["monitors.0.regions.0"], tone: "bad", aside: "241 ms" },
      { text: "Virginia fail,", from: ["monitors.0.regions.1"], tone: "bad", aside: "118 ms" },
      { text: "Singapore passes.", from: ["monitors.0.regions.2"], tone: "good", aside: "236 ms" },
      { text: "The server answers with 5xx errors.", from: ["monitors.0.openIncident.errorClass"], tone: "bad" },
      { text: "checkout v2.31.0 was deployed 4 minutes before the first failure.", from: ["monitors.0.openIncident.summary"], quote: DEPLOY_TEXT },
    ],
    joined: ["monitors.0.type", "monitors.0.openIncident.openedAt"],
    folded: [],
  },
  {
    tab: "Last incident",
    question: "When did the last incident start and end?",
    tool: "list_incidents",
    args: { limit: 1 },
    answer: { incidents: [INCIDENT_SUMMARY], truncated: true },
    phrases: [
      { text: "The last incident was on Shop checkout.", from: ["incidents.0.monitorName"] },
      { text: "The first round failed at 14:06 UTC,", from: ["incidents.0.firstFailureAt"], tone: "bad" },
      { text: "the incident opened at 14:07", from: ["incidents.0.openedAt"], tone: "bad" },
      { text: "and was resolved at 14:21.", from: ["incidents.0.resolvedAt"], tone: "good" },
      { text: "Frankfurt and", from: ["incidents.0.failingRegions"], tone: "bad" },
      { text: "Virginia failed.", from: ["incidents.0.failingRegions"], tone: "bad" },
      { text: "It was open for 14 minutes.", from: ["incidents.0.durationMs"] },
    ],
    joined: [],
    folded: [],
  },
  {
    tab: "Deploy before it",
    question: "Was there a deploy before it?",
    tool: "get_incident",
    args: { incidentId: INCIDENT },
    answer: {
      incident: {
        ...INCIDENT_SUMMARY,
        timeline: [
          { at: OPENED, kind: "OPENED", actor: "system", errorClass: "HTTP_5XX", failingRegions: ["fra", "iad"] },
          { at: OPENED, kind: "DEPLOY_DETECTED", actor: "system", service: "checkout", version: "v2.31.0" },
          { at: OPENED, kind: "ALERT_QUEUED", actor: "system", event: "DOWN" },
          delivered("DOWN", ALERTED),
          { at: RESOLVED, kind: "RESOLVED", actor: "system" },
          { at: RESOLVED, kind: "ALERT_QUEUED", actor: "system", event: "RECOVERED" },
          delivered("RECOVERED", RECOVERED),
        ],
        timelineTruncated: false,
        alerts: [alert("DOWN", ALERTED), alert("RECOVERED", RECOVERED)],
        suspectedDeploy: { id: DEPLOY, service: "checkout", version: "v2.31.0", deployedAt: DEPLOYED },
      },
    },
    phrases: [
      { text: "The first round failed at 14:06 UTC", from: ["incident.firstFailureAt"], tone: "bad" },
      { text: "in Frankfurt", from: ["incident.failingRegions"], tone: "bad" },
      { text: "and Virginia.", from: ["incident.failingRegions"], tone: "bad" },
      { text: "A deploy 4 minutes earlier may be related:", from: ["incident.summary"], quote: DEPLOY_TEXT },
      { text: "checkout v2.31.0,", from: ["incident.suspectedDeploy.service", "incident.suspectedDeploy.version"] },
      { text: "deployed at 14:02 UTC.", from: ["incident.suspectedDeploy.deployedAt"] },
    ],
    joined: [
      "incident.status", "incident.resolvedAt", "incident.failingRegions", "incident.durationMs", "incident.timelineTruncated",
      "incident.suspectedDeploy.version",
    ],
    folded: ["incident.timeline", "incident.alerts"],
  },
];

/** A piece of a printed line. `path` is the field it belongs to. */
export type Token = { text: string; kind: "key" | "value" | "mark" | "fold"; path: string };
export type Line = { depth: number; tokens: Token[] };

/** The answer as indented JSON. A list of one opens on the line of its first entry, and closes on the line of its end. */
export function print({ answer, joined, folded }: Pick<Example, "answer" | "joined" | "folded">): Line[] {
  const lines: Line[] = [{ depth: 0, tokens: [] }];
  const put = (text: string, kind: Token["kind"], path: string) => lines[lines.length - 1]!.tokens.push({ text, kind, path });
  const next = (depth: number) => lines.push({ depth, tokens: [] });
  const flat = (v: object) => JSON.stringify(v, null, 1).replace(/\s*\n\s*/g, " ");

  function value(v: unknown, path: string, depth: number) {
    if (typeof v !== "object" || v === null) put(JSON.stringify(v), "value", path);
    else if (folded.includes(path)) put(`[ ${(v as unknown[]).length} entries ]`, "fold", path);
    else if (Array.isArray(v) && typeof v[0] === "string") put(`[${v.map((x) => JSON.stringify(x)).join(", ")}]`, "value", path);
    else if (Array.isArray(v) && v.length === 1) {
      put("[", "mark", path);
      value(v[0], `${path}.0`, depth);
      put("]", "mark", path);
    } else if (Array.isArray(v)) {
      put("[", "mark", path);
      v.forEach((x, i) => {
        next(depth + 1);
        put(flat(x as object), "value", `${path}.${i}`);
        if (i < v.length - 1) put(",", "mark", path);
      });
      next(depth);
      put("]", "mark", path);
    } else object(v as Record<string, unknown>, path, depth);
  }

  function object(o: Record<string, unknown>, path: string, depth: number) {
    // The outer object shares its line with its first field, so nothing below it is indented for it.
    const outer = path === "";
    put(outer ? "{ " : "{", "mark", path);
    Object.entries(o).forEach(([k, v], i, all) => {
      const at = outer ? k : `${path}.${k}`;
      if (outer || joined.includes(at)) {
        if (i > 0) put(" ", "mark", path);
      } else next(depth + 1);
      put(`"${k}": `, "key", at);
      value(v, at, outer ? depth : depth + 1);
      if (i < all.length - 1) put(",", "mark", path);
    });
    if (outer) put(" }", "mark", path);
    else {
      next(depth);
      put("}", "mark", path);
    }
  }

  object(answer, "", 0);
  return lines;
}

/** Whether a token belongs to the field, or to something inside it. */
export const within = (path: string, field: string) => path === field || path.startsWith(`${field}.`);
