// outbox.payload, version 1 (D50). Written by the evaluator (Go: services/evaluator outbox.go) and the
// API (test sends), read by the notifier. Shared fixtures: proto/testdata/
// alert_payload_{down,recovered}.json and notice_payload_cert.json.
import { z } from "zod";
import { REASONS } from "../changes/outages.js";
import { ACCOUNT_MAIL_KINDS, type AccountMailKind, MAILED_CHANGES, type MailedChange } from "../lib/accountmail.js";

const iso = z.string().datetime({ offset: true });

export type AlertPayload = {
  v: 1;
  event: "DOWN" | "RECOVERED";
  incidentId: string;
  monitor: { id: string; name: string; host: string };
  errorClass: string | null;
  failingRegions: string[];
  expectedRegions: string[];
  summary: string;
  firstFailureAt: string;
  openedAt: string;
  resolvedAt: string | null;
};

export const alertPayloadSchema: z.ZodType<AlertPayload> = z.object({
  v: z.literal(1),
  event: z.enum(["DOWN", "RECOVERED"]),
  incidentId: z.string().uuid(),
  monitor: z.object({ id: z.string().uuid(), name: z.string(), host: z.string() }),
  errorClass: z.string().nullable(),
  failingRegions: z.array(z.string()),
  expectedRegions: z.array(z.string()),
  summary: z.string(),
  firstFailureAt: iso,
  openedAt: iso,
  resolvedAt: iso.nullable(),
});

export type TestPayload = {
  v: 1; event: "TEST"; kind: "test" | "verify_email" | AccountMailKind; channelName: string; link?: string;
  providers?: ("github" | "google")[]; apiTokens?: number; readTokens?: number; changes?: MailedChange[]; more?: number;
};

export const testPayloadSchema: z.ZodType<TestPayload> = z.object({
  v: z.literal(1),
  event: z.literal("TEST"),
  kind: z.enum(["test", "verify_email", ...ACCOUNT_MAIL_KINDS]),
  channelName: z.string(),
  link: z.string().url().optional(),
  providers: z.array(z.enum(["github", "google"])).min(1).optional(),
  apiTokens: z.number().int().positive().optional(),
  readTokens: z.number().int().positive().optional(),
  changes: z.array(z.object({
    at: iso, app: z.string().nullable(), monitorId: z.string(), monitor: z.string().nullable(), what: z.array(z.enum(REASONS)).min(1),
  })).min(1).max(MAILED_CHANGES).optional(),
  more: z.number().int().positive().optional(),
});

type NoticeBase = {
  v: 1; monitor: { id: string; name: string; host: string };
  summary: string; at: string; facts: { label: string; value: string }[];
};
/** The certificate's dates for programs. Users' webhooks get it: fields may be added, not renamed or removed. */
export type CertNoticeData = {
  notAfter: string; daysLeft: number; warningStepDays: number; issuer: string | null; [added: string]: unknown;
};
/** A slowdown for programs: each city's usual and new speed. Fields may be added, as above. */
export type RegressionNoticeData = {
  changepointAt: string;
  cities: { region: string; city: string; beforeMs: number; afterMs: number; [added: string]: unknown }[];
  deploy: { service: string; version: string; deployedAt: string; [added: string]: unknown } | null;
  [added: string]: unknown;
};
/** A message about a monitor that belongs to no incident (D79). */
export type NoticePayload = NoticeBase &
  ({ event: "CERT_EXPIRY"; data: CertNoticeData } | { event: "REGRESSION"; data: RegressionNoticeData });

// Loose: a field added later must not stop the notice, and reaches webhooks unchanged.
const noticeBase = {
  v: z.literal(1),
  monitor: z.looseObject({ id: z.string().uuid(), name: z.string(), host: z.string() }),
  summary: z.string(),
  at: iso,
  facts: z.array(z.looseObject({ label: z.string(), value: z.string() })),
};
export const noticePayloadSchema: z.ZodType<NoticePayload> = z.discriminatedUnion("event", [
  z.looseObject({
    ...noticeBase,
    event: z.literal("CERT_EXPIRY"),
    data: z.looseObject({ notAfter: iso, daysLeft: z.number(), warningStepDays: z.number(), issuer: z.string().nullable() }),
  }),
  z.looseObject({
    ...noticeBase,
    event: z.literal("REGRESSION"),
    data: z.looseObject({
      changepointAt: iso,
      cities: z.array(z.looseObject({ region: z.string(), city: z.string(), beforeMs: z.number(), afterMs: z.number() })).min(1),
      deploy: z.looseObject({ service: z.string(), version: z.string(), deployedAt: iso }).nullable(),
    }),
  }),
]);

export type Payload = AlertPayload | NoticePayload | TestPayload;
