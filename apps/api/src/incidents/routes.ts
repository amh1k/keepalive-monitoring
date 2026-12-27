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

/** Public text: Postgres can't store NUL, and lone surrogates aren't valid text. Line breaks and tabs are fine. */
const updateSchema = z.strictObject({
  message: z.string().trim().min(1).max(1000)
    .regex(/^(?:[^\p{Cc}\p{Cs}]|[\n\r\t])*$/u, "Control characters aren't allowed"),
});

export function incidentsRouter(deps: Deps): Router {
  const r = Router();
  // Before requireUser, so its 401 has the header too.
  r.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  r.use(requireUser(deps));
  const id = (params: unknown): string => {
    const p = idParam.safeParse(params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Incident not found");
    return p.data.id;
  };
  r.get("/", async (req, res) => {
    res.json({ incidents: await svc.listIncidents(deps, req.user!.id, { ...listQuery.parse(req.query), monitors: "all" }) });
  });
  r.get("/:id", async (req, res) => {
    res.json({ incident: await svc.getIncident(deps, req.user!.id, id(req.params), "all") });
  });
  r.post("/:id/ack", async (req, res) => {
    res.json({ incident: await svc.acknowledge(deps, req.user!, id(req.params), "all") });
  });
  r.post("/:id/updates", async (req, res) => {
    if (req.user!.isGuest) throw new HttpError(403, "GUEST_NOT_ALLOWED", "Create an account to post public updates");
    const incidentId = id(req.params);
    const { message } = updateSchema.parse(req.body ?? {});
    res.status(201).json({ update: await svc.postUpdate(deps, req.user!.id, incidentId, message) });
  });
  return r;
}
