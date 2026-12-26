// Browser sign-in for the MCP server (docs/PRODUCT_SPEC.md 4.13): the question and its answer for the web app, the
// connected apps in Settings, and the token endpoint for the apps themselves.
import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response, Router } from "express";
import { z } from "zod";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { noStore } from "../deploys/routes.js";
import { HttpError } from "../lib/errors.js";
import { consentPage, isOurResource } from "./metadata.js";
import { register, RegistrationError } from "./registration.js";
import { answerRequest, guestsCant, openRequest } from "./requests.js";
import { listConnections, removeConnection } from "./service.js";
import { giveBack, isVerifier, redeemCode, renew, type TokenPair } from "./tokens.js";

const openSchema = z.object({ query: z.string().max(8000) });
/** Strict: a misspelled limit must not mean "no limit". */
const answerSchema = z.strictObject({
  allow: z.boolean(), access: z.enum(["read", "write"]).optional(), monitors: z.union([z.literal("all"), z.array(z.uuid())]).optional(),
});
/** 32 random bytes, as openRequest makes them. */
const requestId = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const connectionId = z.object({ id: z.uuid() });

const membersOnly: RequestHandler = (req, _res, next) => {
  if (req.user!.isGuest) throw guestsCant();
  next();
};

/** What the consent page calls. `limit` counts by user, because opening a request loads an address of the app's choice. */
export function connectRouter(deps: Deps, limit: RequestHandler): Router {
  const r = Router();
  r.use(noStore, requireUser(deps), membersOnly);
  r.post("/", limit, async (req, res) => {
    const { query } = openSchema.parse(req.body ?? {});
    res.json(await openRequest(deps, req.user!.id, query));
  });
  r.post("/:id", async (req, res) => {
    const p = requestId.safeParse(req.params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Request not found");
    const answer = answerSchema.parse(req.body ?? {});
    res.json({ url: await answerRequest(deps, req.user!, p.data.id, answer) });
  });
  return r;
}

/** The connected apps in Settings. */
export function connectionsRouter(deps: Deps): Router {
  const r = Router();
  r.use(noStore, requireUser(deps));
  r.get("/", async (req, res) => {
    res.json({ connections: await listConnections(deps, req.user!.id) });
  });
  r.delete("/:id", async (req, res) => {
    const p = connectionId.safeParse(req.params);
    if (!p.success) throw new HttpError(404, "NOT_FOUND", "Connected app not found");
    await removeConnection(deps, req.user!.id, p.data.id);
    res.status(204).end();
  });
  return r;
}

/** An error in the form that apps expect (RFC 6749, section 5.2), not in ours. */
class TokenError extends Error {
  constructor(readonly error: string, readonly description: string, readonly status = 400) {
    super(description);
  }
}

const tooMany = () => new TokenError("temporarily_unavailable", "Too many failed requests, try again later", 429);

/** The fields of the form. One that is sent twice, or no form at all, is refused. */
function formOf(req: Request): Partial<Record<string, string>> {
  const body = req.body as Record<string, unknown> | undefined;
  if (body === undefined) throw new TokenError("invalid_request", "Send the parameters as application/x-www-form-urlencoded");
  if (Object.values(body).some((v) => typeof v !== "string")) throw new TokenError("invalid_request", "A parameter was sent more than once");
  // Apps have no secret here. One that sends a secret takes us for another server.
  if (req.get("authorization") !== undefined || body.client_secret || body.client_assertion) {
    throw new TokenError("invalid_client", "Client authentication is not supported", 401);
  }
  return body as Partial<Record<string, string>>;
}

async function tokensFor(deps: Deps, form: Partial<Record<string, string>>): Promise<TokenPair> {
  if (form.resource !== undefined && !isOurResource(deps.config, form.resource)) {
    throw new TokenError("invalid_target", "The resource is not this MCP server");
  }
  let pair: Awaited<ReturnType<typeof renew>>;
  if (form.grant_type === "authorization_code") {
    if (!form.code || !form.client_id) throw new TokenError("invalid_request", "code and client_id are required");
    if (!isVerifier(form.code_verifier ?? "")) throw new TokenError("invalid_request", "code_verifier is missing or malformed");
    pair = await redeemCode(deps, {
      code: form.code, clientId: form.client_id, verifier: form.code_verifier!, redirectUri: form.redirect_uri,
    });
  } else if (form.grant_type === "refresh_token") {
    if (!form.refresh_token) throw new TokenError("invalid_request", "refresh_token is required");
    pair = await renew(deps, form.refresh_token, form.client_id);
  } else {
    throw new TokenError("unsupported_grant_type", "Use authorization_code or refresh_token");
  }
  if (pair === "slow down") throw new TokenError("temporarily_unavailable", "Too many renewals, try again later", 429);
  if (!pair) throw new TokenError("invalid_grant", "The code or token is wrong, was used before, has expired or was revoked");
  return pair;
}

const registrationError: ErrorRequestHandler = (err: unknown, _req, res, next) => {
  const status = (err as { status?: unknown }).status;
  if (err instanceof RegistrationError) {
    res.status(400).json({ error: err.error, error_description: err.description });
  } else if (status === 429) {
    res.status(429).json({ error: "temporarily_unavailable", error_description: "Too many registrations, try again later" });
  } else if (typeof status === "number" && status < 500) {
    // From the body parser: too large, or not JSON.
    res.status(status).json({ error: "invalid_client_metadata", error_description: "The request could not be read" });
  } else {
    next(err);
  }
};

/** For apps without a document of their own. */
function addRegistration(r: Router, deps: Deps, limit: RequestHandler): void {
  r.post("/register", limit, express.json({ limit: "16kb" }), (req, res) => {
    res.status(201).json(register(deps.config, req.body));
  });
  r.use("/register", registrationError);
  // The query goes on as it came. The page reads and checks it.
  r.get("/authorize", (req, res) => {
    const at = req.originalUrl.indexOf("?");
    res.status(302).setHeader("Location", consentPage(deps.config) + (at < 0 ? "" : req.originalUrl.slice(at)));
    res.end();
  });
}

/**
 * The endpoints that apps call themselves: no cookies, no CORS. Only failed requests count, by address, because the
 * users of claude.ai share its addresses.
 */
export function tokenRouter(deps: Deps, limit: { failures: RequestHandler; register: RequestHandler }): Router {
  const r = Router();
  r.use(noStore);
  if (deps.config.mcpRegistration) addRegistration(r, deps, limit.register);
  const form = express.urlencoded({ extended: false, limit: "16kb" });
  /** Counts a failure of this address, and says whether there were too many. */
  const isOver = (req: Request, res: Response) =>
    new Promise<boolean>((resolve) => void limit.failures(req, res, (over?: unknown) => resolve(over !== undefined)));
  r.post("/token", form, async (req, res) => {
    const pair = await tokensFor(deps, formOf(req));
    res.json({
      access_token: pair.accessToken, token_type: "Bearer", expires_in: pair.expiresIn, refresh_token: pair.refreshToken, scope: pair.scope,
    });
  });
  // RFC 7009: the answer is the same for a token that we don't know.
  r.post("/revoke", form, async (req, res) => {
    const { token, client_id: clientId } = formOf(req);
    if (!token) throw new TokenError("invalid_request", "token is required");
    const ended = await giveBack(deps, token, clientId);
    const over = !ended && (await isOver(req, res));
    if (over) throw tooMany();
    res.status(200).end();
  });

  const onError: ErrorRequestHandler = async (err: unknown, req, res, next) => {
    const status = (err as { status?: unknown }).status;
    // Errors of the body parser have a status too: too large, or a charset we can't read.
    const known = err instanceof TokenError ? err
      : typeof status === "number" && status < 500 ? new TokenError("invalid_request", "The request could not be read", status) : undefined;
    if (!known) return next(err);
    // Whatever others at this address do, an app must learn that its sign-in is over.
    const ended = known.error === "invalid_grant" && (req.body as { grant_type?: unknown }).grant_type === "refresh_token";
    const e = known.status !== 429 && !ended && (await isOver(req, res)) ? tooMany() : known;
    if (e.status === 401) res.setHeader("WWW-Authenticate", "Basic");
    res.status(e.status).json({ error: e.error, error_description: e.description });
  };
  r.use(onError);
  return r;
}
