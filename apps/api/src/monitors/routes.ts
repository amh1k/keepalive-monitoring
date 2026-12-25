import { Router } from "express";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { getPolicies, putPolicies } from "../channels/service.js";
import { putPoliciesSchema } from "../channels/schemas.js";
import { HttpError } from "../lib/errors.js";
import { checksQuery, createMonitorSchema, historyQuery, idParam, latencyQuery, roundsQuery, updateMonitorSchema } from "./schemas.js";
import * as svc from "./service.js";

export function monitorsRouter(deps: Deps): Router {
  const r = Router();
  r.use(requireUser(deps));
  const id = (params: unknown): string => {
    const p = idParam.safeParse(params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Monitor not found");
    return p.data.id;
  };

  r.get("/", async (req, res) => {
    res.json({ monitors: await svc.listMonitors(deps, req.user!.id) });
  });
  r.post("/", async (req, res) => {
    const input = createMonitorSchema.parse(req.body ?? {});
    res.status(201).json({ monitor: await svc.createMonitor(deps, req.user!, input) });
  });
  // Before "/:id", which would take "history" for an id.
  r.get("/history", async (req, res) => {
    const { rounds } = historyQuery.parse(req.query);
    res.json({ history: await svc.history(deps, req.user!.id, rounds) });
  });
  r.get("/:id", async (req, res) => {
    res.json({ monitor: await svc.getMonitor(deps, req.user!.id, id(req.params)) });
  });
  r.patch("/:id", async (req, res) => {
    const monitorId = id(req.params);
    const patch = updateMonitorSchema.parse(req.body ?? {});
    res.json({ monitor: await svc.updateMonitor(deps, req.user!, monitorId, patch) });
  });
  r.post("/:id/pause", async (req, res) => {
    res.json({ monitor: await svc.setPaused(deps, req.user!.id, id(req.params), true) });
  });
  r.post("/:id/resume", async (req, res) => {
    res.json({ monitor: await svc.setPaused(deps, req.user!.id, id(req.params), false) });
  });
  r.delete("/:id", async (req, res) => {
    await svc.deleteMonitor(deps, req.user!.id, id(req.params));
    res.status(204).end();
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
