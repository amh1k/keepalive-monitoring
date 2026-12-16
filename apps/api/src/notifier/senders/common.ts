// Pieces every sender shares: payload parsing, the transport, and text formatting.
import type { BlockList, LookupFunction } from "node:net";
import { classifyError, classifyHttp } from "../classify.js";
import { postJson } from "../http.js";
import { alertLinks } from "../links.js";
import { type AlertPayload, alertPayloadSchema, type TestPayload, testPayloadSchema } from "../payload.js";
import type { OutboxRow, Outcome } from "../types.js";

export type Links = ReturnType<typeof alertLinks>;

export type SendContext = {
  webUrl: string;
  linkSecret: string;
  lookup: LookupFunction;
  allow?: BlockList;
  now: () => Date;
};

export function parsePayload(row: OutboxRow): AlertPayload | TestPayload | null {
  const schema = row.eventType === "TEST" ? testPayloadSchema : alertPayloadSchema;
  const r = schema.safeParse(row.payload);
  return r.success ? r.data : null;
}

export const isAlert = (p: AlertPayload | TestPayload): p is AlertPayload => p.event !== "TEST";

export function linksFor(p: AlertPayload | TestPayload, ctx: SendContext): Links | null {
  return isAlert(p) ? alertLinks(p, ctx, ctx.now()) : null;
}

/** "2026-12-22 10:00:20 UTC" */
export function utc(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export function regionsLine(p: AlertPayload): string {
  return `${p.failingRegions.join(", ") || "none"} of ${p.expectedRegions.join(", ")}`;
}

export const invalidPayload: Outcome = { kind: "failed", error: "invalid payload" };

export async function post(
  url: string,
  body: unknown,
  ctx: SendContext,
  signal: AbortSignal,
  headers?: Record<string, string>,
): Promise<Outcome> {
  try {
    return classifyHttp(await postJson(url, body, { signal, lookup: ctx.lookup, allow: ctx.allow, headers }));
  } catch (e) {
    return classifyError(e);
  }
}
