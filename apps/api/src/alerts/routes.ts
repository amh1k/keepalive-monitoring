import { Router } from "express";
import { z } from "zod";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { HttpError } from "../lib/errors.js";
import { getAlert, retryAlert } from "./service.js";

const idParam = z.object({ id: z.uuid() });

export function alertsRouter(deps: Deps): Router {
  const r = Router();
  r.use(requireUser(deps));
  const id = (params: unknown): string => {
    const p = idParam.safeParse(params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Alert not found");
    return p.data.id;
  };
  r.get("/:id", async (req, res) => {
    res.json({ alert: await getAlert(deps, req.user!.id, id(req.params)) });
  });
  r.post("/:id/retry", async (req, res) => {
    res.json({ alert: await retryAlert(deps, req.user!.id, id(req.params)) });
  });
  return r;
}
