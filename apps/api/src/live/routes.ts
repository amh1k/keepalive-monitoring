import { Router, type Response } from "express";
import { z } from "zod";
import type { Deps } from "../app.js";
import { requireUser } from "../auth/middleware.js";
import { HttpError } from "../lib/errors.js";
import { apiMetrics } from "../lib/metrics.js";
import { isRevoked } from "../lib/sessions.js";
import type { LiveHub } from "./hub.js";

export const MAX_UNSENT_BYTES = 256 * 1024;
const MAX_MONITORS = 50;

/** Writes to an SSE response, ending it instead when the client has fallen too far behind. */
export function sseWriter(
  res: Pick<Response, "write" | "end" | "writableLength" | "destroyed" | "writableEnded">,
  limit = MAX_UNSENT_BYTES,
) {
  return (chunk: string) => {
    // After end() the response stays undestroyed until it closes; a write then would emit an
    // unhandled ERR_STREAM_WRITE_AFTER_END.
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > limit) {
      res.end();
      return;
    }
    res.write(chunk);
  };
}

type LiveConn = { closed: boolean; cleanup?: () => void };

const idsSchema = z.array(z.uuid()).min(1).max(MAX_MONITORS);

export function liveRouter(deps: Deps, hub: LiveHub, heartbeatMs = 15_000): Router {
  const router = Router();
  // Listen for close before any await, including requireUser's. A client that leaves while we
  // wait on Postgres would otherwise fire "close" before anyone listens, and its subscription and
  // timer would leak.
  router.get("/", (_req, res, next) => {
    const conn: LiveConn = { closed: false };
    res.locals.live = conn;
    res.on("close", () => {
      conn.closed = true;
      conn.cleanup?.();
    });
    next();
  }, requireUser(deps), async (req, res) => {
    const conn = res.locals.live as LiveConn;
    const raw = typeof req.query.monitors === "string" ? req.query.monitors : "";
    const ids = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
    const parsed = idsSchema.safeParse(ids);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_FAILED", `Give 1 to ${MAX_MONITORS} monitor ids`, parsed.error.issues);
    }
    const owned = await deps.prisma.monitors.count({
      where: { id: { in: parsed.data }, user_id: req.user!.id, deleted_at: null },
    });
    if (owned !== parsed.data.length) throw new HttpError(404, "NOT_FOUND", "Monitor not found");
    // The client may have left during requireUser's or our own query: set nothing up for it.
    if (conn.closed || res.destroyed || req.socket.destroyed) return;

    res.status(200).set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    res.flushHeaders();
    const write = sseWriter(res);
    const end = () => {
      if (!res.writableEnded) res.end();
    };
    write("retry: 3000\n\n");
    const remove = hub.add(parsed.data, (json) => write(`event: live\ndata: ${json}\n\n`), end);
    const session = { sub: req.user!.id, iat: req.user!.iat };
    const ping = setInterval(() => {
      write(": ping\n\n");
      // isRevoked never rejects.
      void isRevoked(deps, session).then((revoked) => {
        if (!revoked) return;
        conn.cleanup?.();
        end();
      });
    }, heartbeatMs);
    apiMetrics.sseOpened();
    let cleaned = false;
    conn.cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(ping);
      remove();
      apiMetrics.sseClosed();
    };
    // Headers are already out; "ready" tells the client every channel is subscribed, so a REST
    // reload from now on can miss nothing (D25).
    try {
      await hub.whenSubscribed(parsed.data);
    } catch (err) {
      deps.log.warn("live stream not subscribed, closing it", { requestId: req.id, err: String(err) });
      conn.cleanup();
      end();
      return;
    }
    if (!conn.closed && !res.destroyed) write("event: ready\ndata: {}\n\n");
  });
  return router;
}
