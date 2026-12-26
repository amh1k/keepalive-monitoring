import express, { type RequestHandler, Router } from "express";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { HttpError } from "../lib/errors.js";
import { createTokenSchema, deploySchema, deploysQuery, idParam } from "./schemas.js";
import { listDeploys, recordDeploy } from "./service.js";
import { createToken, findApiToken, listTokens, requireToken, revokeToken } from "./tokens.js";

export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

/**
 * The handlers of POST /api/v2/deploys, called by CI. Not a Router: one would answer OPTIONS itself, before CORS.
 * The body is parsed only for a token that is known and under its limit.
 */
export function deployWebhook(deps: Deps, limit: { token: RequestHandler; unknown: RequestHandler }): RequestHandler[] {
  return [
    noStore,
    requireToken((token) => findApiToken(deps, token, "deploys:write"), limit.unknown),
    limit.token,
    express.json({ limit: "16kb" }),
    async (req, res) => {
      const input = deploySchema.parse(req.body ?? {});
      const { repeated, ...answer } = await recordDeploy(deps, req.tokenUser!.id, input);
      res.status(repeated ? 200 : 201).json(answer);
    },
  ];
}

/** What the web app reads. */
export function deploysRouter(deps: Deps): Router {
  const r = Router();
  r.use(requireUser(deps));
  r.get("/", async (req, res) => {
    const { hours, monitorId } = deploysQuery.parse(req.query);
    res.json({ deploys: await listDeploys(deps, req.user!.id, { monitors: "all", hours, monitorId }) });
  });
  return r;
}

export function tokensRouter(deps: Deps): Router {
  const r = Router();
  r.use(noStore);
  r.use(requireUser(deps));
  r.get("/", async (req, res) => {
    res.json({ tokens: await listTokens(deps, req.user!.id) });
  });
  r.post("/", async (req, res) => {
    const { name, scope } = createTokenSchema.parse(req.body ?? {});
    res.status(201).json(await createToken(deps, req.user!.id, name, scope));
  });
  r.delete("/:id", async (req, res) => {
    const p = idParam.safeParse(req.params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "API token not found");
    await revokeToken(deps, req.user!.id, p.data.id);
    res.status(204).end();
  });
  return r;
}
