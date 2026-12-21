import { Router } from "express";
import { z } from "zod";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { PANEL_MODES } from "./modes.js";
import { getDemo, setChaosMode } from "./service.js";

// No session id is accepted: the session is always the caller's (D58).
const chaosSchema = z.strictObject({ mode: z.enum(PANEL_MODES) });

export function demoRouter(deps: Deps): Router {
  const r = Router();
  r.use(requireUser(deps));
  r.get("/", async (req, res) => {
    res.json({ demo: await getDemo(deps, req.user!.id, req.ip) });
  });
  r.post("/chaos", async (req, res) => {
    const { mode } = chaosSchema.parse(req.body ?? {});
    res.json({ demo: await setChaosMode(deps, req.user!, mode) });
  });
  return r;
}
