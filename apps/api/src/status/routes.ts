import { Router } from "express";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { HttpError } from "../lib/errors.js";
import { createPageSchema, idParam, putPageMonitorsSchema, updatePageSchema } from "./schemas.js";
import * as svc from "./service.js";

/** The owner's side of status pages. The public page is served elsewhere, on its own hostname (D90). */
export function statusRouter(deps: Deps): Router {
  const r = Router();
  const id = (params: unknown): string => {
    const p = idParam.safeParse(params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Status page not found");
    return p.data.id;
  };

  // Before requireUser, so its 401 has the header too.
  r.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  r.use(requireUser(deps));
  r.get("/", async (req, res) => {
    res.json({ statusPages: await svc.listPages(deps, req.user!.id) });
  });
  r.post("/", async (req, res) => {
    if (req.user!.isGuest) throw svc.guestNotAllowed();
    const input = createPageSchema.parse(req.body ?? {});
    res.status(201).json({ statusPage: await svc.createPage(deps, req.user!, input) });
  });
  r.get("/:id", async (req, res) => {
    res.json({ statusPage: await svc.getPage(deps, req.user!.id, id(req.params)) });
  });
  r.patch("/:id", async (req, res) => {
    const pageId = id(req.params);
    const patch = updatePageSchema.parse(req.body ?? {});
    res.json({ statusPage: await svc.updatePage(deps, req.user!.id, pageId, patch) });
  });
  r.put("/:id/monitors", async (req, res) => {
    const pageId = id(req.params);
    const { monitors } = putPageMonitorsSchema.parse(req.body ?? {});
    res.json({ statusPage: await svc.replaceMonitors(deps, req.user!.id, pageId, monitors) });
  });
  r.delete("/:id", async (req, res) => {
    await svc.deletePage(deps, req.user!.id, id(req.params));
    res.status(204).end();
  });
  return r;
}
