import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { RequestHandler } from "express";

/** W3C Trace Context ids carried through a request, its log lines and the events it publishes. */
export type TraceContext = { traceId: string; spanId: string };

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const ZERO_TRACE = "0".repeat(32);
const ZERO_SPAN = "0".repeat(16);

/** Parses a version-00 traceparent header; null when it is missing or invalid. */
export function parseTraceparent(h: string | undefined): TraceContext | null {
  const m = h ? TRACEPARENT.exec(h.trim()) : null;
  if (!m || m[1] === ZERO_TRACE || m[2] === ZERO_SPAN) return null;
  return { traceId: m[1]!, spanId: m[2]! };
}

function randomHex(bytes: number, zero: string): string {
  for (;;) {
    const s = randomBytes(bytes).toString("hex");
    if (s !== zero) return s;
  }
}

/** A traceparent with a new span id, in the given trace or a new one. */
export function newTraceparent(traceId?: string): string {
  return `00-${traceId ?? randomHex(16, ZERO_TRACE)}-${randomHex(8, ZERO_SPAN)}-01`;
}

export const requestContext = new AsyncLocalStorage<{ traceparent: string; traceId: string }>();

/** The traceparent of the request being handled, if any. */
export function currentTraceparent(): string | undefined {
  return requestContext.getStore()?.traceparent;
}

/** Keeps a valid incoming traceparent's trace id (else starts a trace) and runs the rest of the request in it. */
export function traceMiddleware(): RequestHandler {
  return (req, _res, next) => {
    const traceId = parseTraceparent(req.get("traceparent"))?.traceId;
    const traceparent = newTraceparent(traceId);
    requestContext.run({ traceparent, traceId: parseTraceparent(traceparent)!.traceId }, next);
  };
}
