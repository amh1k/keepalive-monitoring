import type { OAuthEndpoints } from "./auth/oauth/providers.js";
import { randomUUID } from "node:crypto";
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import type { Request, RequestHandler, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import { accuracyRouter } from "./accuracy/routes.js";
import { alertsRouter } from "./alerts/routes.js";
import { ackRouter } from "./ack/routes.js";
import { ACCESS_COOKIE } from "./auth/cookies.js";
import { authRouter } from "./auth/routes.js";
import { verifyAccessToken } from "./auth/service.js";
import { changesRouter } from "./changes/routes.js";
import { channelsRouter } from "./channels/routes.js";
import type { Config } from "./config.js";
import type { FetchDocument } from "./connect/clients.js";
import { RESOURCE_METADATA_PATH, resourceMetadata, serverMetadata } from "./connect/metadata.js";
import { connectionsRouter, connectRouter, tokenRouter } from "./connect/routes.js";
import { deploysRouter, deployWebhook, tokensRouter } from "./deploys/routes.js";
import { tokenLimitKey } from "./deploys/tokens.js";
import type { PrismaClient } from "./lib/db.js";
import { errorHandler, HttpError, notFoundHandler } from "./lib/errors.js";
import type { Logger } from "./lib/log.js";
import { requestContext, traceMiddleware } from "./lib/trace.js";
import { redactPath } from "./lib/redact.js";
import type { Redis } from "./lib/redis.js";
import { demoRouter } from "./demo/routes.js";
import { incidentsRouter } from "./incidents/routes.js";
import { LiveHub } from "./live/hub.js";
import { liveRouter } from "./live/routes.js";
import { mcpEndpoint } from "./mcp/routes.js";
import { monitorsRouter } from "./monitors/routes.js";
import { pingLimitKey, pingRouter } from "./ping/routes.js";
import { regionsRouter } from "./regions/routes.js";
import { clearsPages, publicStatusRouter } from "./status/public.js";
import { statusRouter } from "./status/routes.js";

export type Deps = {
  config: Config; prisma: PrismaClient; redis: Redis; subscriber: Redis; log: Logger;
  /** Tests only: a fake GitHub and Google (D72). Production always uses OAUTH_ENDPOINTS. */
  oauthEndpoints?: OAuthEndpoints;
  /** Tests only: the documents of apps that connect. Production always loads them from their addresses. */
  fetchDocument?: FetchDocument;
};

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const MIN = 60_000;

/** A Redis-backed limiter that fails open while Redis is down (Review Focus 4). */
function limiter(
  deps: Deps, name: string, windowMs: number, limit: number,
  keyGenerator?: (req: Request, res: Response) => string,
): RequestHandler {
  const store = new RedisStore({
    prefix: `ka:rl:${name}:`,
    sendCommand: (command: string, ...args: string[]) =>
      deps.redis.call(command, ...args) as Promise<RedisReply>,
  });
  // The store loads its Lua scripts at construction; while Redis is down those promises reject
  // before anyone awaits them. It reloads them on the next request, so this rejection is harmless.
  for (const k of ["incrementScriptSha", "getScriptSha"] as const) {
    (store as unknown as Record<string, Promise<unknown>>)[k]?.catch(() => {});
  }
  return rateLimit({
    windowMs,
    limit,
    store,
    passOnStoreError: true,
    ...(keyGenerator && { keyGenerator }),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, _res, next) =>
      next(new HttpError(429, "RATE_LIMITED", "Too many requests, try again later")),
  });
}

/**
 * The general limit. With a valid access token a request counts by user, so people behind one address don't share.
 * Guests count by address as well: anyone can make several. Everything else counts by address alone.
 */
function apiLimiter(deps: Deps): RequestHandler {
  const address = limiter(deps, "api", 15 * MIN, 300);
  const user = limiter(deps, "api-user", 15 * MIN, 1200, (_req, res) => res.locals.limitUser as string);
  const guests = limiter(deps, "api-guests", 15 * MIN, 3000);
  return (req, res, next) => {
    const token: unknown = req.cookies?.[ACCESS_COOKIE];
    const claims = typeof token === "string" ? verifyAccessToken(deps, token) : undefined;
    if (!claims) return address(req, res, next);
    res.locals.limitUser = claims.sub;
    // The own limit first: a guest who is over it takes nothing from the others.
    return user(req, res, claims.guest ? (err?: unknown) => (err ? next(err) : guests(req, res, next)) : next);
  };
}

/** One "request" line per request when it finishes; /healthz is not logged. */
export function requestLog(log: Logger): RequestHandler {
  return (req, res, next) => {
    const path = req.originalUrl.split("?")[0]!;
    if (path === "/healthz") return next();
    const start = performance.now();
    const traceId = requestContext.getStore()?.traceId;
    let done = false;
    const line = () => {
      if (done) return;
      done = true;
      log.info("request", {
        method: req.method,
        // Repeated slashes would hide a token from redactPath.
        path: redactPath(path.replace(/\/{2,}/g, "/")),
        status: res.statusCode,
        ms: Math.round(performance.now() - start),
        request_id: req.id,
        trace_id: traceId,
      });
    };
    res.once("finish", line);
    res.once("close", line);
    next();
  };
}

export function createApp(deps: Deps, opts: { heartbeatMs?: number } = {}): express.Express {
  const { config } = deps;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);

  // Answers are data, not pages. The status pages replace this policy with their own.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    next();
  });
  app.use((req, res, next) => {
    req.id = randomUUID();
    res.setHeader("X-Request-Id", req.id);
    const id = req.id;
    req.log = {
      info: (m, f) => deps.log.info(m, { requestId: id, ...f }),
      warn: (m, f) => deps.log.warn(m, { requestId: id, ...f }),
      error: (m, f) => deps.log.error(m, { requestId: id, ...f }),
    };
    next();
  });
  app.use(traceMiddleware());
  app.use(requestLog(deps.log));

  app.get("/healthz", async (_req, res) => {
    const [db, redis] = await Promise.all([
      deps.prisma.$queryRaw`SELECT 1`.then(() => "ok", () => "error"),
      deps.redis.ping().then(() => "ok", () => "error"),
    ]);
    res.status(db === "ok" && redis === "ok" ? 200 : 503).json({ db, redis });
  });

  // Before everything a browser needs: cron jobs send no Origin and get no cookies.
  app.use("/hb", pingRouter(deps, {
    token: limiter(deps, "hb", 5 * MIN, 60, pingLimitKey),
    unknown: limiter(deps, "hb-unknown", 15 * MIN, 60),
  }));

  // Public status pages, on their own host in production (D90). No rate limit: visitors share Cloudflare's
  // addresses, and the page memory protects the database.
  app.use("/s", publicStatusRouter(deps));

  // CI sends no Origin: before the check, and with its own body parser. Other methods go on to the web app's routes.
  app.post("/api/v2/deploys", deployWebhook(deps, {
    token: limiter(deps, "deploy", 60 * MIN, 60, tokenLimitKey),
    unknown: limiter(deps, "deploy-unknown", 15 * MIN, 60),
  }));

  // AI assistants, with a token of their own: no Origin, no cookies, and no CORS. The same goes for how they get one.
  if (config.mcp) {
    app.get(RESOURCE_METADATA_PATH, resourceMetadata(config));
    app.get("/.well-known/oauth-protected-resource", resourceMetadata(config));
    app.get("/.well-known/oauth-authorization-server", serverMetadata(config));
    app.use("/oauth", tokenRouter(deps, {
      failures: limiter(deps, "oauth-failed", 15 * MIN, 300),
      register: limiter(deps, "oauth-register", 60 * MIN, 60),
    }));
    app.all("/mcp", mcpEndpoint(deps, {
      // By user: more tokens don't give more requests.
      user: limiter(deps, "mcp", 15 * MIN, 300, (req) => req.tokenUser!.id),
      unknown: limiter(deps, "mcp-unknown", 15 * MIN, 60),
    }));
  }

  app.use("/api", cors({ origin: config.webOrigins, credentials: true }));
  app.use("/api", (req, _res, next) => {
    if (STATE_CHANGING.has(req.method)) {
      const origin = req.get("origin");
      if (!origin || !config.webOrigins.includes(origin)) {
        throw new HttpError(403, "BAD_ORIGIN", "Requests must come from the Keepalive web app");
      }
    }
    next();
  });
  app.use(cookieParser());
  app.use("/api", apiLimiter(deps));
  app.use(express.json({ limit: "64kb" }));

  app.use(
    "/api/v2/auth",
    authRouter(deps, {
      auth: limiter(deps, "auth", 15 * MIN, 20),
      guest: limiter(deps, "guest", 60 * MIN, 5),
    }),
  );

  app.use("/api/v2/live", liveRouter(deps, new LiveHub(deps.subscriber, deps.log), opts.heartbeatMs));
  app.use("/api/v2/regions", regionsRouter(deps));
  app.use("/api/v2/accuracy", accuracyRouter(deps));
  app.use("/api/v2/monitors", clearsPages(deps), monitorsRouter(deps));
  // Test sends: 5 per 10 min per user (the route runs after requireUser).
  app.use("/api/v2/channels", channelsRouter(deps, { test: limiter(deps, "test", 10 * MIN, 5, (req) => req.user!.id) }));
  app.use("/api/v2/alerts", alertsRouter(deps));
  app.use("/api/v2/incidents", clearsPages(deps), incidentsRouter(deps));
  app.use("/api/v2/status-pages", statusRouter(deps));
  app.use("/api/v2/deploys", deploysRouter(deps));
  app.use("/api/v2/tokens", tokensRouter(deps));
  if (config.mcp) {
    app.use("/api/v2/connect", connectRouter(deps, limiter(deps, "connect", 15 * MIN, 30, (req) => req.user!.id)));
    app.use("/api/v2/connections", connectionsRouter(deps));
    // Also while writing is switched off: what was changed before can still be undone.
    app.use("/api/v2/app-changes", clearsPages(deps), changesRouter(deps));
  }
  app.use("/api/v2/demo", demoRouter(deps));
  app.use("/api/v2/ack", ackRouter(deps, limiter(deps, "ack", 15 * MIN, 20)));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
