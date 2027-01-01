// The tools that read, through the same functions as the web app's routes, which scope every query to the user. Each is
// here twice: with all that views.ts chooses for a connection that only reads, and reduced as in plain.ts for one that
// may write.
import { z } from "zod";
import type { Deps } from "../app.js";
import { listDeploys } from "../deploys/service.js";
import { getIncident, listIncidents } from "../incidents/service.js";
import { HttpError } from "../lib/errors.js";
import { checks, getMonitor, history, listMonitors, listRounds, loadServices, userTexts } from "../monitors/service.js";
import { getUptime, listUptime } from "../monitors/uptime.js";
import { sees, type Visible } from "../monitors/visible.js";
import * as p from "./plain.js";
import { type AddTool, READS } from "./tool.js";
import { availability, toAvailability } from "./uptime.js";
import * as v from "./views.js";

/** More than an account can have today. */
const MONITOR_LIMIT = 50;
/** How far back the answers of rounds are read, as in history(). */
const ANSWERS_MINUTES = 2 * 24 * 60;
/** Any monitor has at most one unresolved incident. */
const OPEN_LIMIT = 100;

const limit = z.number().int().min(1).max(50).default(20).describe("At most this many, the newest");
const byMonitor = z.uuid().optional().describe("Only of this monitor: its id from list_monitors");
const status = z.enum(v.STATUSES).optional().describe("Only monitors with this status. PENDING has no judged check yet.");

const listMonitorsText = "Lists the user's monitors with their status, the last check, the newest answer of each region, the availability of the last 30 days and the open incident, if there is one. ";
const TOOLS = {
  listMonitors: { name: "list_monitors", title: "List monitors", annotations: READS },
  getMonitor: {
    name: "get_monitor", title: "Get one monitor", annotations: READS,
    description: "Returns one monitor: its settings and thresholds, the newest result of each region in the last 24 hours with the time of every phase, "
      + "and the last rounds with each region's answer, and its availability over 24 hours, 7, 30 and 90 days. A round is one check from all regions.",
    input: z.strictObject({
      monitorId: z.uuid().describe("The id from list_monitors"),
      rounds: z.number().int().min(1).max(30).default(10).describe("How many of the last rounds"),
    }),
  },
  listIncidents: {
    name: "list_incidents", title: "List incidents", annotations: READS,
    input: z.strictObject({
      status: z.enum(["open", "all"]).default("all").describe("open: not resolved yet, also when acknowledged"), monitorId: byMonitor, limit,
    }),
  },
  getIncident: {
    name: "get_incident", title: "Get one incident", annotations: READS,
    description: "Returns one incident: the diagnosis, the timeline, the alerts that were sent or failed, and the deploy that may have caused it.",
    input: z.strictObject({ incidentId: z.uuid().describe("The id from list_incidents or list_monitors") }),
  },
  listDeploys: {
    name: "list_deploys", title: "List deploys", annotations: READS,
    description: "Lists recent deploys, newest first, of the services that are linked to the user's monitors. Deploys of other services are not included.",
    input: z.strictObject({ hours: z.number().int().min(1).max(48).default(24).describe("How far back"), monitorId: byMonitor, limit }),
  },
};

/** The same answer as for an id that doesn't exist. */
export function assertVisible(visible: Visible, monitorId: string): void {
  if (!sees(visible, monitorId)) throw new HttpError(404, "NOT_FOUND", "Monitor not found");
}

async function loadList(deps: Deps, userId: string, visible: Visible) {
  const [monitors, last, open, uptime] = await Promise.all([
    listMonitors(deps, userId, visible), history(deps, userId, 1),
    listIncidents(deps, userId, { monitors: visible, status: "open", limit: OPEN_LIMIT }),
    listUptime(deps, userId, visible),
  ]);
  const incidents = new Map(open.map((i) => [i.monitorId, i]));
  return monitors.map((m) => ({ m, last: last[m.id]?.at(-1), open: incidents.get(m.id), uptime: uptime[m.id] }));
}

const firstPage = <T>(all: T[]) => ({ monitors: all.slice(0, MONITOR_LIMIT), total: all.length, truncated: all.length > MONITOR_LIMIT });

async function loadMonitor(deps: Deps, userId: string, visible: Visible, monitorId: string, rounds: number) {
  assertVisible(visible, monitorId);
  const m = await getMonitor(deps, userId, monitorId);
  const [closed, uptime] = await Promise.all([listRounds(deps, userId, monitorId, rounds), getUptime(deps, userId, monitorId)]);
  // A cron job's rounds have no regions.
  if (m.type === "HEARTBEAT") return { m, closed, results: [], since: new Date(0), uptime };
  // The checks of these rounds and no more: back to the oldest of them. A minute more, for the database's clock.
  const now = Date.now();
  const oldest = closed.at(-1)?.scheduledAt;
  const minutes = oldest instanceof Date ? Math.min(Math.ceil((now - oldest.getTime()) / 60_000), ANSWERS_MINUTES) + 1 : 0;
  const results = minutes > 0 ? await checks(deps, userId, monitorId, minutes) : [];
  return { m, closed, results, since: new Date(now - ANSWERS_MINUTES * 60_000), uptime };
}

/** One more than asked for, to know whether there are more. */
const loadIncidents = (deps: Deps, userId: string, visible: Visible, q: { status: "open" | "all"; monitorId?: string | undefined; limit: number }) =>
  listIncidents(deps, userId, { monitors: visible, status: q.status, limit: q.limit + 1, ...(q.monitorId !== undefined && { monitorId: q.monitorId }) });

export function fullTools(tool: AddTool, deps: Deps, userId: string, visible: Visible): void {
  tool({
    ...TOOLS.listMonitors, description: `${listMonitorsText}Use status DOWN to find what is down now and why.`, input: z.strictObject({ status }),
    output: z.object({ monitors: z.array(v.monitorSummary), total: z.number(), truncated: z.boolean() }),
  }, async (q) => {
    const all = (await loadList(deps, userId, visible)).map(({ m, last, open, uptime }) => v.toMonitorSummary(m, last, open, uptime));
    return firstPage(all.filter((m) => q.status === undefined || m.status === q.status));
  });

  tool({
    ...TOOLS.getMonitor, output: z.object({ monitor: v.monitorDetail, availability, latest: z.array(v.regionResult), recentRounds: z.array(v.round) }),
  }, async (q) => {
    const { m, closed, results, since, uptime } = await loadMonitor(deps, userId, visible, q.monitorId, q.rounds);
    return { monitor: v.toMonitorDetail(m), availability: toAvailability(uptime), latest: m.latest.map((r) => v.toRegionResult(r, m.target)), recentRounds: v.toRounds(closed, results, since) };
  });

  tool({
    ...TOOLS.listIncidents, description: "Lists the user's incidents, newest first: when each one began and ended, what failed, where, and the diagnosis.",
    output: z.object({ incidents: z.array(v.incidentSummary), truncated: z.boolean() }),
  }, async (q) => {
    const found = await loadIncidents(deps, userId, visible, q);
    return { incidents: found.slice(0, q.limit).map(v.toIncidentSummary), truncated: found.length > q.limit };
  });

  tool({ ...TOOLS.getIncident, output: z.object({ incident: v.incidentDetail }) },
    async (q) => ({ incident: v.toIncidentDetail(await getIncident(deps, userId, q.incidentId, visible)) }));

  tool({ ...TOOLS.listDeploys, output: z.object({ deploys: z.array(v.deploy), truncated: z.boolean() }) }, async (q) => {
    const found = await listDeploys(deps, userId, { monitors: visible, hours: q.hours, monitorId: q.monitorId });
    return { deploys: found.slice(0, q.limit).map(v.toDeploy), truncated: found.length > q.limit };
  });
}

export function plainTools(tool: AddTool, deps: Deps, userId: string, visible: Visible): void {
  tool({
    ...TOOLS.listMonitors,
    description: `${listMonitorsText}Use status DOWN to find what is down now. A name or address that a connected app wrote is null: use find to look for it.`,
    input: z.strictObject({
      status,
      find: z.string().trim().min(1).max(300).optional()
        .describe("Only monitors with this text in their name or address, also when the name or address is not shown"),
    }),
    output: z.object({ monitors: z.array(p.monitorSummary), total: z.number(), truncated: z.boolean() }),
  }, async (q) => {
    const rows = await loadList(deps, userId, visible);
    const texts = await userTexts(deps, userId, q.find);
    const all = rows.filter(({ m }) => q.find === undefined || texts.get(m.id)?.found)
      .map(({ m, last, open, uptime }) => p.toMonitorSummary(m, texts.get(m.id), last, open, uptime));
    return firstPage(all.filter((m) => q.status === undefined || m.status === q.status));
  });

  tool({
    ...TOOLS.getMonitor, output: z.object({ monitor: p.monitorDetail, availability, latest: z.array(p.regionResult), recentRounds: z.array(p.round) }),
  }, async (q) => {
    const { m, closed, results, since, uptime } = await loadMonitor(deps, userId, visible, q.monitorId, q.rounds);
    const texts = await userTexts(deps, userId);
    return { monitor: p.toMonitorDetail(m, texts.get(m.id)), availability: toAvailability(uptime), latest: p.toRegionResults(m.latest), recentRounds: p.toRounds(closed, results, since) };
  });

  tool({
    ...TOOLS.listIncidents, description: "Lists the user's incidents, newest first: when each one began and ended, what failed and where.",
    output: z.object({ incidents: z.array(p.incidentSummary), truncated: z.boolean() }),
  }, async (q) => {
    const found = await loadIncidents(deps, userId, visible, q);
    const texts = await userTexts(deps, userId);
    return { incidents: found.slice(0, q.limit).map((i) => p.toIncidentSummary(i, texts.get(i.monitorId))), truncated: found.length > q.limit };
  });

  tool({
    ...TOOLS.getIncident,
    description: "Returns one incident: what failed and where, the timeline, the alerts that were sent or failed, and the deploy that may have caused it.",
    output: z.object({ incident: p.incidentDetail }),
  }, async (q) => {
    const i = await getIncident(deps, userId, q.incidentId, visible);
    const [texts, services] = await Promise.all([userTexts(deps, userId), loadServices(deps, i.monitorId)]);
    return { incident: p.toIncidentDetail(i, texts.get(i.monitorId), services) };
  });

  tool({ ...TOOLS.listDeploys, output: z.object({ deploys: z.array(p.deploy), truncated: z.boolean() }) }, async (q) => {
    const found = await listDeploys(deps, userId, { monitors: visible, hours: q.hours, monitorId: q.monitorId });
    return { deploys: found.slice(0, q.limit).map(p.toDeploy), truncated: found.length > q.limit };
  });
}
