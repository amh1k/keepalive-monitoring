import { z } from "zod";
import { servicesSchema } from "../deploys/schemas.js";
import { formatHostPort, parseHostPort, UnsafeMonitorUrlError, validateMonitorUrl } from "../lib/ssrf.js";

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const RESERVED_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "user-agent"]);

const headersSchema = z
  .record(z.string(), z.string().max(1024).refine((v) => !/[\r\n]/.test(v), "Header values cannot contain CR or LF"))
  .superRefine((h, ctx) => {
    const names = Object.keys(h);
    if (names.length > 20) ctx.addIssue({ code: "custom", message: "At most 20 headers" });
    const seen = new Set<string>();
    for (const n of names) {
      const lower = n.toLowerCase();
      if (!HEADER_NAME.test(n)) ctx.addIssue({ code: "custom", path: [n], message: "Invalid header name" });
      else if (RESERVED_HEADERS.has(lower) || lower.startsWith("x-keepalive-")) {
        ctx.addIssue({ code: "custom", path: [n], message: "This header is set by Keepalive" });
      }
      if (seen.has(lower)) ctx.addIssue({ code: "custom", path: [n], message: "Duplicate header name" });
      seen.add(lower);
    }
  });

const statusRange = z
  .tuple([z.number().int().min(100).max(599), z.number().int().min(100).max(599)])
  .refine(([from, to]) => from <= to, "A range must be [from, to] with from ≤ to");

/** Syntax only; DNS resolution (assertPublicMonitorUrl) happens in the service. */
const targetSchema = z
  .string()
  .max(2048)
  .superRefine((t, ctx) => {
    try {
      validateMonitorUrl(t);
    } catch (e) {
      if (!(e instanceof UnsafeMonitorUrlError)) throw e;
      // An allow-listed private address is re-checked with the allow list in the service.
      if (!/public host$/.test(e.message)) ctx.addIssue({ code: "custom", message: e.message });
    }
  });

/** Becomes the text that is stored: lower case, the port always written. Syntax only, like targetSchema. */
const hostPortSchema = (defaultPort?: number) =>
  z.string().max(2048).transform((t, ctx) => {
    try {
      return formatHostPort(parseHostPort(t, defaultPort));
    } catch (e) {
      if (!(e instanceof UnsafeMonitorUrlError)) throw e;
      ctx.addIssue({ code: "custom", message: e.message });
      return z.NEVER;
    }
  });

export const fields = {
  name: z.string().min(1).max(100),
  target: targetSchema,
  method: z.enum(["GET", "HEAD", "POST"]),
  body: z.string().refine((b) => Buffer.byteLength(b, "utf8") <= 16384, "The body is at most 16 KiB").nullable(),
  headers: headersSchema,
  expectStatus: z.array(statusRange).min(1).max(10),
  keyword: z.string().min(1).max(256).nullable(),
  keywordMode: z.enum(["CONTAINS", "NOT_CONTAINS"]).nullable(),
  timeoutMs: z.number().int().min(1000).max(30000),
  intervalS: z.number().int().min(30).max(3600),
  regions: z.array(z.string().regex(/^[a-z]{3}$/)).min(1).max(8)
    .refine((r) => new Set(r).size === r.length, "Regions must be unique"),
  quorum: z.number().int().min(1).nullable(),
  failureThreshold: z.number().int().min(1).max(10),
  recoveryThreshold: z.number().int().min(1).max(10),
  followRedirects: z.boolean(),
  // At most the longest timeout: a slower check times out first, and the column is int4.
  maxLatencyMs: z.number().int().positive().max(30000).nullable(),
  tlsWarnDays: z.number().int().min(1).max(90),
  tags: z.array(z.string().min(1).max(32)).max(20),
  services: servicesSchema,
};

type Shape = {
  type?: "HTTP" | "KEYWORD" | "TCP" | "TLS";
  method?: string;
  body?: string | null;
  keyword?: string | null;
  keywordMode?: string | null;
  regions?: string[];
  quorum?: number | null;
};

/** Cross-field rules that only need the request itself (the service re-checks them on the merged row). */
export function checkCrossFields(m: Shape, ctx: z.RefinementCtx): void {
  if (m.body != null && m.method !== undefined && m.method !== "POST") {
    ctx.addIssue({ code: "custom", path: ["body"], message: "A body is only allowed with POST" });
  }
  if (m.type === "HTTP" && (m.keyword != null || m.keywordMode != null)) {
    ctx.addIssue({ code: "custom", path: ["keyword"], message: "keyword is only allowed for KEYWORD monitors" });
  }
  if (m.type === "KEYWORD" && (m.keyword == null || m.keywordMode == null)) {
    ctx.addIssue({ code: "custom", path: ["keyword"], message: "KEYWORD monitors need keyword and keywordMode" });
  }
  if (m.quorum != null && m.regions && m.quorum > m.regions.length) {
    ctx.addIssue({ code: "custom", path: ["quorum"], message: "quorum is at most the number of regions" });
  }
}

const createHttpSchema = z
  .object({
    type: z.enum(["HTTP", "KEYWORD"]),
    name: fields.name,
    target: fields.target,
    method: fields.method.default("GET"),
    body: fields.body.default(null),
    headers: fields.headers.default({}),
    expectStatus: fields.expectStatus.default([[200, 399]]),
    keyword: fields.keyword.default(null),
    keywordMode: fields.keywordMode.default(null),
    timeoutMs: fields.timeoutMs.default(10000),
    intervalS: fields.intervalS.default(60),
    regions: fields.regions.optional(), // default: all enabled regions
    quorum: fields.quorum.default(null),
    failureThreshold: fields.failureThreshold.default(2),
    recoveryThreshold: fields.recoveryThreshold.default(2),
    followRedirects: fields.followRedirects.default(false),
    maxLatencyMs: fields.maxLatencyMs.default(null),
    tlsWarnDays: fields.tlsWarnDays.default(14),
    tags: fields.tags.default([]),
    services: fields.services.default([]),
  })
  .strict()
  .superRefine(checkCrossFields);
export type CreateHttpMonitor = z.infer<typeof createHttpSchema>;

/** What a TCP or TLS monitor has: no HTTP field, and no latency limit, which the probe ignores for them. */
const portFields = {
  name: fields.name,
  timeoutMs: fields.timeoutMs,
  intervalS: fields.intervalS,
  regions: fields.regions,
  quorum: fields.quorum,
  failureThreshold: fields.failureThreshold,
  recoveryThreshold: fields.recoveryThreshold,
  tags: fields.tags,
  services: fields.services,
};
const portDefaults = {
  ...portFields,
  timeoutMs: fields.timeoutMs.default(10000),
  intervalS: fields.intervalS.default(60),
  regions: fields.regions.optional(), // default: all enabled regions
  quorum: fields.quorum.default(null),
  failureThreshold: fields.failureThreshold.default(2),
  recoveryThreshold: fields.recoveryThreshold.default(2),
  tags: fields.tags.default([]),
  services: fields.services.default([]),
};
const tcpTarget = hostPortSchema();
const tlsTarget = hostPortSchema(443);

/** Names the fields this type doesn't have. */
const only = (type: "TCP" | "TLS") => ({
  error: (iss: { code?: string; keys?: string[] }) => {
    if (iss.code !== "unrecognized_keys") return undefined;
    const keys = iss.keys ?? [];
    return keys.includes("type") ? "A monitor's type can't be changed" : `Not available for ${type} monitors: ${keys.join(", ")}`;
  },
});

const createTcpSchema = z
  .strictObject({ type: z.literal("TCP"), target: tcpTarget, ...portDefaults }, only("TCP"))
  .superRefine(checkCrossFields);
const createTlsSchema = z
  .strictObject({ type: z.literal("TLS"), target: tlsTarget, ...portDefaults, tlsWarnDays: fields.tlsWarnDays.default(14) }, only("TLS"))
  .superRefine(checkCrossFields);
export type CreatePortMonitor = z.infer<typeof createTcpSchema> | z.infer<typeof createTlsSchema>;

const TIME_ZONES = new Set(["UTC", ...Intl.supportedValuesOf("timeZone")]);

/** The list has one name per zone, and not every browser uses the same one (Asia/Calcutta, Asia/Kolkata): other names are looked up. */
export function isTimeZone(tz: string): boolean {
  if (TIME_ZONES.has(tz)) return true;
  if (!/^[A-Z][A-Za-z_]+(\/[A-Z][A-Za-z0-9_+-]*){1,2}$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Only the form of an expression: the scheduler has the one parser, and answers with nextDueAt or scheduleError. */
const cronExprSchema = z.string()
  .transform((e) => e.replace(/[ \t]+/g, " ").trim())
  .superRefine((e, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    if (e.length > 100) issue("A cron expression has at most 100 characters");
    else if (e !== "" && !/^[0-9A-Za-z*/, -]+$/.test(e)) issue("A cron expression can only have letters, digits, spaces and * / , -");
    else if (e.split(" ").length !== 5) {
      issue("A cron expression has five fields: minute, hour, day of the month, month and day of the week");
    }
  });

export const schedule = {
  periodS: z.number().int().min(60).max(30 * 24 * 3600),
  cronExpr: cronExprSchema,
  timezone: z.string().max(64).refine(isTimeZone, "Unknown time zone"),
  graceS: z.number().int().min(0).max(24 * 3600),
};

/** A period, or an expression with its time zone. The zone is never assumed. */
function checkSchedule(s: { periodS?: number | undefined; cronExpr?: string | undefined; timezone?: string | undefined }, ctx: z.RefinementCtx): void {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (s.periodS !== undefined && s.cronExpr !== undefined) issue("cronExpr", "Use a period or a cron expression, not both");
  else if (s.cronExpr !== undefined && s.timezone === undefined) issue("timezone", "A cron expression needs a time zone");
  else if (s.cronExpr === undefined && s.timezone !== undefined) issue("timezone", "A time zone needs a cron expression");
}

const createHeartbeatSchema = z
  .object({
    type: z.literal("HEARTBEAT"),
    name: fields.name,
    periodS: schedule.periodS.optional(),
    cronExpr: schedule.cronExpr.optional(),
    timezone: schedule.timezone.optional(),
    graceS: schedule.graceS.default(300),
    services: fields.services.default([]),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.periodS === undefined && s.cronExpr === undefined && s.timezone === undefined) {
      ctx.addIssue({ code: "custom", path: ["periodS"], message: "Give a period or a cron expression" });
    }
    checkSchedule(s, ctx);
  });
export type CreateHeartbeat = z.infer<typeof createHeartbeatSchema>;

/** One member per kind of monitor, each with its own fields. */
export const createMonitorSchema = z.discriminatedUnion("type", [
  createHttpSchema, createTcpSchema, createTlsSchema, createHeartbeatSchema,
]);
export type CreateMonitor = z.infer<typeof createMonitorSchema>;

/** Throws a ZodError. Without a known type the union only reports `type`: such a body is read as an HTTP monitor's, so every wrong field is named. */
export function parseCreateMonitor(body: unknown): CreateMonitor {
  const r = createMonitorSchema.safeParse(body);
  if (r.success) return r.data;
  if (r.error.issues.some((i) => i.code === "invalid_union" && i.path[0] === "type")) return createHttpSchema.parse(body);
  throw r.error;
}

/** Partial; `type` can't change. Leaving out `headers` or `services` keeps them. */
export const updateMonitorSchema = z
  .object({
    name: fields.name,
    target: fields.target,
    method: fields.method,
    body: fields.body,
    headers: fields.headers,
    expectStatus: fields.expectStatus,
    keyword: fields.keyword,
    keywordMode: fields.keywordMode,
    timeoutMs: fields.timeoutMs,
    intervalS: fields.intervalS,
    regions: fields.regions,
    quorum: fields.quorum,
    failureThreshold: fields.failureThreshold,
    recoveryThreshold: fields.recoveryThreshold,
    followRedirects: fields.followRedirects,
    maxLatencyMs: fields.maxLatencyMs,
    tlsWarnDays: fields.tlsWarnDays,
    tags: fields.tags,
    services: fields.services,
  })
  .partial()
  .strict()
  .superRefine(checkCrossFields);
export type UpdateMonitor = z.infer<typeof updateMonitorSchema>;

/** Partial, for a TCP or TLS monitor. */
export const updateTcpSchema = z
  .strictObject({ target: tcpTarget, ...portFields }, only("TCP")).partial().superRefine(checkCrossFields);
export const updateTlsSchema = z
  .strictObject({ target: tlsTarget, ...portFields, tlsWarnDays: fields.tlsWarnDays }, only("TLS")).partial()
  .superRefine(checkCrossFields);

/** All that can change about a cron job monitor. */
export const updateHeartbeatSchema = z.object({ name: fields.name, tags: fields.tags, services: fields.services, ...schedule }).partial().strict()
  .superRefine(checkSchedule);
export type UpdateHeartbeat = z.infer<typeof updateHeartbeatSchema>;

const intParam = (def: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(def);
export const roundsQuery = z.object({ limit: intParam(60, 1, 500) });
/** The dashboard's squares: how many closed rounds per monitor. */
export const historyQuery = z.object({ rounds: intParam(40, 1, 60) });
export const latencyQuery = z.object({ hours: intParam(24, 1, 48) });
export const checksQuery = z.object({ minutes: intParam(60, 1, 180) });
/** A round's scheduledAt, as every answer writes it: UTC with milliseconds. */
export const roundParam = z.object({
  // Postgres has no year 0, and no round is this old.
  scheduledAt: z.iso.datetime({ precision: 3 }).transform((s) => new Date(s)).pipe(z.date().min(new Date("2000-01-01T00:00:00Z"))),
});
export const idParam = z.object({ id: z.uuid() });
