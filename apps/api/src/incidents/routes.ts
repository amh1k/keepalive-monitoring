import { Router } from "express";
import { z } from "zod";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { HttpError } from "../lib/errors.js";
import * as svc from "./service.js";

const idParam = z.object({ id: z.uuid() });
const listQuery = z.object({
  status: z.enum(["open", "all"]).default("all"),
  monitorId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export function incidentsRouter(deps: Deps): Router {
  const r = Router();
  r.use(requireUser(deps));
  const id = (params: unknown): string => {
    const p = idParam.safeParse(params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Incident not found");
    return p.data.id;
  };
  r.get("/", async (req, res) => {
    res.json({ incidents: await svc.listIncidents(deps, req.user!.id, listQuery.parse(req.query)) });
  });
  r.get("/:id", async (req, res) => {
    res.json({ incident: await svc.getIncident(deps, req.user!.id, id(req.params)) });
  });
  r.post("/:id/ack", async (req, res) => {
    res.json({ incident: await svc.acknowledge(deps, req.user!, id(req.params)) });
  });
  return r;
}
