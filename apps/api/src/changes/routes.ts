// What connected apps changed, and Undo (docs/PRODUCT_SPEC.md 4.13). Only for the signed-in user on the website.
import { Router } from "express";
import { z } from "zod";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { noStore } from "../deploys/routes.js";
import { HttpError } from "../lib/errors.js";
import { listChanges, markSeen, undoChange } from "./service.js";

const listQuery = z.object({ before: z.uuid().optional() });
/** The newest change the page showed. */
const seenBody = z.object({ newest: z.uuid() });
const idParam = z.object({ id: z.uuid() });

export function changesRouter(deps: Deps): Router {
  const r = Router();
  r.use(noStore, requireUser(deps));
  r.get("/", async (req, res) => {
    const { before } = listQuery.parse(req.query);
    res.json(await listChanges(deps, req.user!.id, before));
  });
  r.post("/seen", async (req, res) => {
    const { newest } = seenBody.parse(req.body);
    res.json({ unseenRisky: await markSeen(deps, req.user!.id, newest) });
  });
  r.post("/:id/undo", async (req, res) => {
    const p = idParam.safeParse(req.params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Change not found");
    res.json({ change: await undoChange(deps, req.user!, p.data.id) });
  });
  return r;
}
