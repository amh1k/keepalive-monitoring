// What connected apps changed, and Undo (docs/PRODUCT_SPEC.md 4.13). Only for the signed-in user on the website.
import { Router } from "express";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { noStore } from "../deploys/routes.js";

export function changesRouter(deps: Deps): Router {
  const r = Router();
  r.use(noStore, requireUser(deps));
  return r;
}
