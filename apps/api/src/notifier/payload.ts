// outbox.payload, version 1 (D50). Written by the evaluator (Go: services/evaluator outbox.go) and the
// API (test sends), read by the notifier. Shared fixtures: proto/testdata/alert_payload_{down,recovered}.json.
import { z } from "zod";
import { ACCOUNT_MAIL_KINDS, type AccountMailKind } from "../lib/accountmail.js";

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
  providers?: ("github" | "google")[];
};

export const testPayloadSchema: z.ZodType<TestPayload> = z.object({
  v: z.literal(1),
  event: z.literal("TEST"),
  kind: z.enum(["test", "verify_email", ...ACCOUNT_MAIL_KINDS]),
  channelName: z.string(),
  link: z.string().url().optional(),
  providers: z.array(z.enum(["github", "google"])).min(1).optional(),
});
