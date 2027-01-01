import { Router } from "express";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { getPolicies, putPolicies } from "../channels/service.js";
import { putPoliciesSchema } from "../channels/schemas.js";
import { HttpError } from "../lib/errors.js";
import { rotatePingToken } from "./heartbeats.js";
import {
  checksQuery, historyQuery, idParam, latencyQuery, parseCreateMonitor, roundsQuery, updateHeartbeatSchema, updateMonitorSchema,
  updateTcpSchema, updateTlsSchema,
} from "./schemas.js";
import * as svc from "./service.js";
import { getUptime, listUptime } from "./uptime.js";

export function monitorsRouter(deps: Deps): Router {
  const r = Router();
  r.use(requireUser(deps));
  const id = (params: unknown): string => {
    const p = idParam.safeParse(params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Monitor not found");
    return p.data.id;
  };

  r.get("/", async (req, res) => {
    res.json({ monitors: await svc.listMonitors(deps, req.user!.id, "all") });
  });
  r.post("/", async (req, res) => {
    const input = parseCreateMonitor(req.body ?? {});
    if (input.type === "HEARTBEAT") {
      res.status(201).json(await svc.createHeartbeat(deps, req.user!, input));
      return;
    }
    res.status(201).json({ monitor: await svc.createMonitor(deps, req.user!, input) });
  });
  // Before "/:id", which would take "history" or "uptime" for an id.
  r.get("/history", async (req, res) => {
    const { rounds } = historyQuery.parse(req.query);
    res.json({ history: await svc.history(deps, req.user!.id, rounds) });
  });
  r.get("/uptime", async (req, res) => {
    res.json({ uptime: await listUptime(deps, req.user!.id, "all") });
  });
  r.get("/:id", async (req, res) => {
    res.json({ monitor: await svc.getMonitor(deps, req.user!.id, id(req.params)) });
  });
  r.patch("/:id", async (req, res) => {
    const monitorId = id(req.params);
    const type = await svc.monitorType(deps, req.user!.id, monitorId);
    if (type === "HEARTBEAT") {
      const patch = updateHeartbeatSchema.parse(req.body ?? {});
      res.json({ monitor: await svc.updateHeartbeat(deps, req.user!.id, monitorId, patch) });
      return;
    }
    const schema = type === "TCP" ? updateTcpSchema : type === "TLS" ? updateTlsSchema : updateMonitorSchema;
    const patch = schema.parse(req.body ?? {});
    res.json({ monitor: await svc.updateMonitor(deps, req.user!, monitorId, patch) });
  });
  r.post("/:id/pause", async (req, res) => {
    res.json({ monitor: await svc.setPaused(deps, req.user!.id, id(req.params), true) });
  });
  r.post("/:id/resume", async (req, res) => {
    res.json({ monitor: await svc.setPaused(deps, req.user!.id, id(req.params), false) });
  });
  r.post("/:id/ping-url", async (req, res) => {
    res.json(await rotatePingToken(deps, req.user!.id, id(req.params)));
  });
  r.delete("/:id", async (req, res) => {
    await svc.deleteMonitor(deps, req.user!.id, id(req.params));
    res.status(204).end();
  });
  r.get("/:id/uptime", async (req, res) => {
    res.json({ uptime: await getUptime(deps, req.user!.id, id(req.params)) });
  });
  r.get("/:id/rounds", async (req, res) => {
    const monitorId = id(req.params);
    const { limit } = roundsQuery.parse(req.query);
    res.json({ rounds: await svc.listRounds(deps, req.user!.id, monitorId, limit) });
  });
  r.get("/:id/latency", async (req, res) => {
    const monitorId = id(req.params);
    const { hours } = latencyQuery.parse(req.query);
    res.json({ latency: await svc.latency(deps, req.user!.id, monitorId, hours) });
  });
  // The slowdowns belong on the latency chart, so it is the same range.
  r.get("/:id/regressions", async (req, res) => {
    const monitorId = id(req.params);
    const { hours } = latencyQuery.parse(req.query);
    res.json({ regressions: await svc.regressions(deps, req.user!.id, monitorId, hours) });
  });
  r.get("/:id/checks", async (req, res) => {
    const monitorId = id(req.params);
    const { minutes } = checksQuery.parse(req.query);
    res.json({ checks: await svc.checks(deps, req.user!.id, monitorId, minutes) });
  });
  r.get("/:id/policies", async (req, res) => {
    res.json({ policies: await getPolicies(deps, req.user!.id, id(req.params)) });
  });
  r.put("/:id/policies", async (req, res) => {
    const monitorId = id(req.params);
    if (req.user!.isGuest) throw new HttpError(403, "GUEST_NOT_ALLOWED", "Create an account to set up alerts");
    const input = putPoliciesSchema.parse(req.body ?? {});
    res.json({ policies: await putPolicies(deps, req.user!, monitorId, input) });
  });
  return r;
}
