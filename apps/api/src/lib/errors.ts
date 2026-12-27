import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { createLogger } from "./log.js";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

const DB_CONNECTION_CODES = new Set([
  "P1001", // can't reach the database server
  "P1002", // the server timed out
  "P1017", // the server closed the connection
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "57P01", // admin_shutdown
  "57P03", // cannot_connect_now
]);
const DB_CONNECTION_KINDS = new Set(["DatabaseNotReachable", "ConnectionClosed", "SocketTimeout"]);

/**
 * Walks an error and everything it wraps: `cause`, AggregateError's `errors`, and the driver-adapter
 * error Prisma attaches to raw-query failures (`meta.driverAdapterError`).
 */
export function someErrorInChain(err: unknown, test: (e: Record<string, unknown>) => boolean): boolean {
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  while (queue.length) {
    const cur = queue.shift();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const e = cur as Record<string, unknown>;
    if (test(e)) return true;
    queue.push(e.cause, (e.meta as Record<string, unknown> | undefined)?.driverAdapterError);
    if (Array.isArray(e.errors)) queue.push(...e.errors);
  }
  return false;
}

/** True when the error (or anything it wraps) says the database could not be reached. */
export function isDbConnectionError(err: unknown): boolean {
  return someErrorInChain(err, (e) => {
    if (e.name === "PrismaClientInitializationError") return true;
    for (const k of ["code", "errorCode", "originalCode"]) {
      if (typeof e[k] === "string" && DB_CONNECTION_CODES.has(e[k] as string)) return true;
    }
    return typeof e.kind === "string" && DB_CONNECTION_KINDS.has(e.kind);
  });
}

/** Postgres can't store the character NUL, as text (22021) or in JSON (22P05). It can be in any text of a request. */
export const isNulCharacter = (err: unknown): boolean =>
  someErrorInChain(err, (e) => ["22021", "22P05"].some((c) => e.code === c || e.originalCode === c));
export const NUL_TEXT = "Text can't contain the character NUL";

const errorBody = (code: string, message: string, details?: unknown) => ({
  error: details === undefined ? { code, message } : { code, message, details },
});

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json(errorBody("NOT_FOUND", "Not found"));
};

const fallbackLog = createLogger();

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const log = req.log ?? fallbackLog;
  if (res.headersSent) {
    log.error("error after headers were sent", { requestId: req.id, err: String(err) });
    res.end();
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json(errorBody(err.code, err.message, err.details));
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json(errorBody("VALIDATION_FAILED", "The request is invalid", err.issues));
    return;
  }
  if (isNulCharacter(err)) {
    res.status(400).json(errorBody("VALIDATION_FAILED", NUL_TEXT));
    return;
  }
  // body-parser errors: malformed JSON, too large, bad charset, and zlib's own for a body that isn't really compressed.
  const e = err as { type?: string; status?: number; code?: unknown };
  if (e?.type === "entity.parse.failed") {
    res.status(400).json(errorBody("VALIDATION_FAILED", "The request body is not valid JSON"));
    return;
  }
  if (e?.type === "entity.too.large") {
    res.status(413).json(errorBody("PAYLOAD_TOO_LARGE", "The request body is too large"));
    return;
  }
  if (typeof e?.status === "number" && e.status >= 400 && e.status < 500 && (typeof e.type === "string" || /^Z_/.test(String(e.code)))) {
    res.status(e.status).json(errorBody("BAD_REQUEST", "The request could not be read"));
    return;
  }
  if (isDbConnectionError(err)) {
    log.error("database unavailable", { requestId: req.id, err: String(err) });
    res.status(503).json(errorBody("DB_UNAVAILABLE", "The database is unavailable, try again shortly"));
    return;
  }
  log.error("unhandled error", {
    requestId: req.id,
    err: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : String(err),
  });
  res.status(500).json(errorBody("INTERNAL", "Something went wrong"));
};
