// The tools that change something, through the same service functions as the website's requests, with the rules, the
// limit, the list and the mail for connected apps on top (docs/PRODUCT_SPEC.md 4.13).
import { z } from "zod";
import type { Deps } from "../app.js";
import { AppChange, type ChangeKind, orTryAgain, reserveWrite } from "../changes/app.js";
import type { Connection } from "../connect/access.js";
import type { TokenUser } from "../deploys/tokens.js";
import { acknowledge, findIncident } from "../incidents/service.js";
import { HttpError } from "../lib/errors.js";
import { fields, parseCreateMonitor, schedule, updateHeartbeatSchema, updateMonitorSchema, updateTcpSchema, updateTlsSchema } from "../monitors/schemas.js";
import { createMonitor, getMonitor, monitorType, setPaused, updateHeartbeat, updateMonitor, userTexts } from "../monitors/service.js";
import type { Visible } from "../monitors/visible.js";
import { pageMemory } from "../status/public.js";
import { appCron, appName, appTarget } from "./appRules.js";
import * as p from "./plain.js";
import { assertVisible } from "./read.js";
import type { AddTool } from "./tool.js";

const NO_CHANNEL = "No alert channel is attached to this monitor yet, so nobody is told when it goes down. The user adds one on the website.";

// The website's schemas check everything once more. A pair is written as a list here: some assistants can't read tuples.
const expectStatus = z.array(z.array(z.number().int().min(100).max(599)).length(2)).min(1).max(10)
  .describe("Accepted HTTP status ranges, [from, to]. For HTTP and KEYWORD");
const settings = {
  name: appName.describe("Letters, digits, spaces and . _ - / ( ) & + # : ' only"),
  target: appTarget.describe("For HTTP and KEYWORD an http or https address without a query string. For TCP and TLS host:port"),
  intervalS: fields.intervalS.describe("Seconds between two checks"),
  timeoutMs: fields.timeoutMs,
  regions: fields.regions.describe("Airport codes such as fra, iad, sin"),
  quorum: fields.quorum.describe("Failing regions needed for DOWN; null is a majority"),
  failureThreshold: fields.failureThreshold.describe("Failed rounds in a row that open an incident"),
  recoveryThreshold: fields.recoveryThreshold.describe("Good rounds in a row that resolve it"),
  expectStatus,
  maxLatencyMs: fields.maxLatencyMs.describe("A slower answer is a failure; null is no limit. For HTTP and KEYWORD"),
  tlsWarnDays: fields.tlsWarnDays.describe("Days before the certificate ends. Not for TCP"),
  keyword: fields.keyword.describe("Only for KEYWORD, together with keywordMode"),
  keywordMode: fields.keywordMode,
};
const createInput = z.strictObject({
  ...z.object(settings).partial().shape, type: z.enum(["HTTP", "KEYWORD", "TCP", "TLS"]), name: settings.name, target: settings.target,
});
const monitorId = z.uuid().describe("The id from list_monitors");
const updateInput = z.strictObject({
  ...z.object({
    ...settings,
    periodS: schedule.periodS.describe("Only for a cron job: seconds between two runs. Replaces the cron expression"),
    cronExpr: appCron.describe("Only for a cron job, together with timezone. Replaces the period"),
    timezone: schedule.timezone.describe("Such as Europe/Berlin or UTC"),
    graceS: schedule.graceS.describe("Only for a cron job: how many seconds late a ping may be"),
  }).partial().shape,
  monitorId,
});

const changed = z.boolean().describe("false: it was like that already, and nothing was written");

export function writeTools(tool: AddTool, deps: Deps, user: TokenUser, visible: Visible): void {
  const userId = user.id;

  /** The connection, if it may write. An ordinary answer and not a 403: some assistants would start a new sign-in at each call. */
  const writer = (): Connection => {
    if (!user.connection) {
      throw new HttpError(403, "READ_ONLY", "This token is read-only. To change monitors, the user connects this assistant by signing in through the browser and chooses \"Read and write\"");
    }
    if (user.connection.access !== "write") {
      throw new HttpError(403, "READ_ONLY", "This connection is read-only. To change monitors, the user removes it in Settings on the website, connects again and chooses \"Read and write\"");
    }
    return user.connection;
  };

  /** One change: counted first, then written. Public status pages show it at once. */
  async function change(by: Connection, kind: ChangeKind, run: (work: AppChange) => Promise<unknown>): Promise<boolean> {
    await reserveWrite(deps, userId, by);
    const work = new AppChange(deps, userId, by, kind);
    try {
      await orTryAgain(() => run(work));
    } finally {
      // Also after an error: a commit whose answer got lost looks like one.
      pageMemory(deps).clear();
    }
    return work.changed;
  }

  const shown = async (id: string) => {
    const [m, texts] = [await getMonitor(deps, userId, id), await userTexts(deps, userId)];
    return p.toMonitorDetail(m, texts.get(m.id));
  };

  /** Answers 404 for a monitor that isn't there or isn't in the user's choice, before the try is counted. */
  async function typeOf(id: string): Promise<string> {
    assertVisible(visible, id);
    const type = await monitorType(deps, userId, id);
    if (type === undefined) throw new HttpError(404, "NOT_FOUND", "Monitor not found");
    return type;
  }

  tool({
    name: "create_monitor", title: "Create a monitor",
    description: "Creates a monitor that checks a website (HTTP), a text on a page (KEYWORD), a port (TCP) or a certificate (TLS). "
      + "Alert channels and cron job monitors are set up on the website.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    input: createInput,
    output: z.object({ monitor: p.monitorDetail, alertChannels: z.number(), note: z.string() }),
  }, async (q) => {
    const by = writer();
    if (visible !== "all") {
      throw new HttpError(403, "CHOSEN_MONITORS_ONLY", "This connection can only use the monitors that the user chose, so it can't create one. The user can create it on the website, or connect again and allow all monitors");
    }
    const input = parseCreateMonitor(q);
    if (input.type === "HEARTBEAT") throw new HttpError(400, "VALIDATION_FAILED", "Cron job monitors are created on the website");
    let id = "";
    await change(by, "CREATED", async (work) => {
      id = (await createMonitor(deps, { id: userId, isGuest: false }, input, work)).id;
    });
    return { monitor: await shown(id), alertChannels: 0, note: NO_CHANNEL };
  });

  tool({
    name: "update_monitor", title: "Change a monitor",
    description: "Changes settings of a monitor. Give only the ones that should change. The user can undo it on the website, "
      + "and is mailed when a change can hide an outage or renames a monitor.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    input: updateInput,
    output: z.object({ monitor: p.monitorDetail, changed }),
  }, async ({ monitorId: id, ...patch }) => {
    const by = writer();
    const type = await typeOf(id);
    if (Object.keys(patch).length === 0) throw new HttpError(400, "VALIDATION_FAILED", "Give at least one setting to change");
    let run: (work: AppChange) => Promise<unknown>;
    if (type === "HEARTBEAT") {
      const input = updateHeartbeatSchema.parse(patch);
      run = (work) => updateHeartbeat(deps, userId, id, input, work);
    } else {
      const input = (type === "TCP" ? updateTcpSchema : type === "TLS" ? updateTlsSchema : updateMonitorSchema).parse(patch);
      run = (work) => updateMonitor(deps, { id: userId, isGuest: false }, id, input, work);
    }
    const done = await change(by, "UPDATED", run);
    return { monitor: await shown(id), changed: done };
  });

  for (const pause of [true, false]) {
    tool({
      name: pause ? "pause_monitor" : "resume_monitor", title: pause ? "Pause a monitor" : "Resume a monitor",
      description: pause
        ? "Stops the checks and alerts of a monitor until it is resumed. The user is mailed about it."
        : "Starts the checks and alerts of a paused monitor again.",
      annotations: { readOnlyHint: false, destructiveHint: pause, idempotentHint: true, openWorldHint: false },
      input: z.strictObject({ monitorId }),
      output: z.object({ monitor: p.monitorDetail, changed }),
    }, async ({ monitorId: id }) => {
      const by = writer();
      await typeOf(id);
      const done = await change(by, pause ? "PAUSED" : "RESUMED", (work) => setPaused(deps, userId, id, pause, work));
      return { monitor: await shown(id), changed: done };
    });
  }

  tool({
    name: "acknowledge_incident", title: "Acknowledge an incident",
    description: "Marks an open incident as seen by the user. It stays open until the monitor recovers. This can't be undone.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    input: z.strictObject({ incidentId: z.uuid().describe("The id from list_incidents or list_monitors") }),
    output: z.object({ incident: p.incidentSummary, changed }),
  }, async ({ incidentId }) => {
    const by = writer();
    await findIncident(deps, userId, incidentId, visible);
    const done = await change(by, "ACKNOWLEDGED", (work) => acknowledge(deps, { id: userId, isGuest: false }, incidentId, visible, work));
    const [i, texts] = [await findIncident(deps, userId, incidentId, visible), await userTexts(deps, userId)];
    return { incident: p.toIncidentSummary(i, texts.get(i.monitorId)), changed: done };
  });
}
