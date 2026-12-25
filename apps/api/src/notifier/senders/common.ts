// Pieces every sender shares: payload parsing, the transport, and text formatting.
import type { BlockList, LookupFunction } from "node:net";
import { classifyError, classifyHttp } from "../classify.js";
import { postJson } from "../http.js";
import { alertLinks } from "../links.js";
import {
  type AlertPayload, alertPayloadSchema, type NoticePayload, noticePayloadSchema, type Payload, type TestPayload, testPayloadSchema,
} from "../payload.js";
import type { OutboxRow, Outcome } from "../types.js";

export type Links = ReturnType<typeof alertLinks>;

export type SendContext = {
  webUrl: string;
  linkSecret: string;
  lookup: LookupFunction;
  allow?: BlockList;
  now: () => Date;
};

const SCHEMAS: Record<OutboxRow["eventType"], { safeParse(v: unknown): { success: boolean; data?: Payload } }> = {
  DOWN: alertPayloadSchema,
  RECOVERED: alertPayloadSchema,
  TEST: testPayloadSchema,
  CERT_EXPIRY: noticePayloadSchema,
  REGRESSION: noticePayloadSchema,
};

export function parsePayload(row: OutboxRow): Payload | null {
  const p = SCHEMAS[row.eventType]?.safeParse(row.payload).data;
  return p && p.event === row.eventType ? p : null;
}

export const isAlert = (p: Payload): p is AlertPayload => p.event === "DOWN" || p.event === "RECOVERED";
export const isNotice = (p: Payload): p is NoticePayload => p.event === "CERT_EXPIRY" || p.event === "REGRESSION";

const oneLine = (s: string) => s.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();

function noticeHeadline(p: NoticePayload): string {
  if (p.event === "REGRESSION") return "Slower than usual";
  // The same steps as the summary (evaluator, certNotice).
  if (Date.parse(p.data.notAfter) - Date.parse(p.at) < 12 * 3600_000) return "Certificate expires in less than 12 hours";
  return `Certificate expires in ${p.data.daysLeft} ${p.data.daysLeft === 1 ? "day" : "days"}`;
}

/** A notice's texts, each on one line. Names and issuers come from other people: the caller escapes all of it. */
export function noticeText(p: NoticePayload): { title: string; summary: string; facts: { label: string; value: string }[] } {
  return {
    title: oneLine(`${noticeHeadline(p)} · ${p.monitor.name}`),
    summary: oneLine(p.summary),
    facts: p.facts.map((f) => ({ label: oneLine(f.label), value: oneLine(f.value) })).filter((f) => f.label && f.value).slice(0, 10),
  };
}

export function linksFor(p: AlertPayload | TestPayload, ctx: SendContext): Links | null {
  return isAlert(p) ? alertLinks(p, ctx, ctx.now()) : null;
}

/** "2026-12-22 10:00:20 UTC" */
export function utc(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/** False for a cron job: it has no host, and its one region "hb" is not a city, so messages name neither. */
export const hasHost = (p: AlertPayload): boolean => p.monitor.host !== "";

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
