import { Router } from "express";
import type { RequestHandler } from "express";
import type { Deps } from "../app.js";
import { acknowledgeByLink, incidentForLink } from "../incidents/service.js";

/** Signed ack links (D54). No session; the app-wide Origin check still guards the POST. */
export function ackRouter(deps: Deps, limit: RequestHandler): Router {
  const r = Router();
  r.use(limit);
  r.get("/:token", async (req, res) => {
    res.json({ incident: await incidentForLink(deps, String(req.params.token)) });
  });
  r.post("/:token", async (req, res) => {
    res.json({ incident: await acknowledgeByLink(deps, String(req.params.token)) });
  });
  return r;
}
