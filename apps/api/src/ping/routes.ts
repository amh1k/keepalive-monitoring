import { type ErrorRequestHandler, type RequestHandler, type Response, Router } from "express";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { sha256 } from "../lib/tokens.js";
import { type PingKind, recordPing } from "../monitors/heartbeats.js";

const METHODS = new Set(["GET", "HEAD", "POST"]);
// The token's letter case matters. The rest is as forgiving as the other routes: any case, one trailing slash.
const PING = /^\/([A-Za-z0-9_-]{22})(?:\/(start|fail))?\/?$/i;

function parsePing(path: string): { token: string; kind: PingKind } | null {
  const m = PING.exec(path);
  return m && { token: m[1]!, kind: (m[2]?.toLowerCase() ?? "ok") as PingKind };
}

/** What the limit per URL counts by: the token's hash, so no Redis key holds a token. */
export const pingLimitKey = (req: { path: string }): string => sha256(parsePing(req.path)?.token ?? "").toString("hex");

// Not res.send(): its ETag could turn a repeated ping's answer into a 304.
function answer(res: Response, status: number, text: string): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(text));
  res.end(text);
}

/** Whether a monitor that isn't deleted has this token. One read of a unique index. */
async function isKnown(deps: Deps, token: string): Promise<boolean> {
  const rows = await deps.prisma.$queryRaw<unknown[]>`
    SELECT 1 FROM heartbeats h JOIN monitors m ON m.id = h.monitor_id
    WHERE h.token_hash = ${sha256(token)} AND m.deleted_at IS NULL`;
  return rows.length > 0;
}

/**
 * /hb/<token>[/start|/fail], called by cron jobs. Mounted before CORS, cookies, the Origin check and the body
 * parser. A body is never read: Node answers `Expect: 100-continue` and discards what still arrives.
 */
export function pingRouter(deps: Deps, limit: { token: RequestHandler; unknown: RequestHandler }): Router {
  const r = Router();
  const notFound: RequestHandler = (_req, res) => answer(res, 404, "Not found");

  r.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!METHODS.has(req.method)) {
      res.setHeader("Allow", "GET, HEAD, POST");
      answer(res, 405, "Method not allowed");
      return;
    }
    if (!parsePing(req.path)) {
      notFound(req, res, next);
      return;
    }
    next();
  });
  // The lookup comes before both limits. An unknown token then gets no Redis key of its own, and a real job is
  // never blocked by what others send from its address. The price: an address over its limit still costs this read.
  const known = Router();
  known.use(limit.token);
  known.use(async (req, res, next) => {
    const { token, kind } = parsePing(req.path)!;
    if (await recordPing(deps, token, kind)) answer(res, 200, "OK");
    else next(); // Replaced or deleted since the lookup.
  });
  r.use(async (req, res, next) => {
    if (await isKnown(deps, parsePing(req.path)!.token)) known(req, res, next);
    else next();
  });
  r.use(limit.unknown);
  r.use(notFound);

  const onError: ErrorRequestHandler = (err, req, res, _next) => {
    if (err instanceof HttpError) {
      answer(res, err.status, err.message);
      return;
    }
    // 503 for every failure: the ping wasn't stored, and curl --retry repeats a 503.
    req.log?.error("ping not stored", { err: String(err) });
    answer(res, 503, "Unavailable, try again");
  };
  r.use(onError);
  return r;
}
