import { Router } from "express";
import type { RequestHandler } from "express";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { HttpError } from "../lib/errors.js";
import { createChannelSchema, deliveriesQuery, idParam, updateChannelSchema, verifySchema } from "./schemas.js";
import * as svc from "./service.js";

export function channelsRouter(deps: Deps, limit: { test: RequestHandler }): Router {
  const r = Router();
  const id = (params: unknown): string => {
    const p = idParam.safeParse(params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Channel not found");
    return p.data.id;
  };

  // No session: the link in the email is the proof (D64).
  r.post("/verify", async (req, res) => {
    const { token } = verifySchema.parse(req.body ?? {});
    res.json({ channel: await svc.verifyEmail(deps, token) });
  });

  r.use(requireUser(deps));
  r.get("/", async (req, res) => {
    res.json({ channels: await svc.listChannels(deps, req.user!.id) });
  });
  r.post("/", async (req, res) => {
    if (req.user!.isGuest) throw new HttpError(403, "GUEST_NOT_ALLOWED", "Create an account to set up alerts");
    const input = createChannelSchema.parse(req.body ?? {});
    res.status(201).json(await svc.createChannel(deps, req.user!, input));
  });
  r.patch("/:id", async (req, res) => {
    const channelId = id(req.params);
    const patch = updateChannelSchema.parse(req.body ?? {});
    res.json({ channel: await svc.updateChannel(deps, req.user!, channelId, patch) });
  });
  r.delete("/:id", async (req, res) => {
    await svc.deleteChannel(deps, req.user!, id(req.params));
    res.status(204).end();
  });
  r.post("/:id/test", limit.test, async (req, res) => {
    res.status(202).json(await svc.sendTest(deps, req.user!, id(req.params)));
  });
  r.get("/:id/deliveries", async (req, res) => {
    const channelId = id(req.params);
    const { limit: n } = deliveriesQuery.parse(req.query);
    res.json({ deliveries: await svc.listDeliveries(deps, req.user!.id, channelId, n) });
  });
  return r;
}
