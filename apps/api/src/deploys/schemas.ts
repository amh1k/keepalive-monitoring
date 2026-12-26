import { z } from "zod";
import { SCOPES } from "./tokens.js";

export const SERVICES_PER_MONITOR = 5;

/** As the database checks it, for deploys and for a monitor's links. */
export const serviceName = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, "Use 1 to 64 letters, digits, dots, hyphens and underscores");

/** The services whose deploys belong to a monitor. */
export const servicesSchema = z.array(serviceName).max(SERVICES_PER_MONITOR)
  .refine((s) => new Set(s).size === s.length, "Services must be unique");

/** One visible line: no control or invisible formatting characters, no line breaks, no lone surrogates. */
const oneLine = (max: number) =>
  z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]*$/u, "Control characters aren't allowed");

/** Becomes the text that is stored: the URL as a browser would write it, so quotes, spaces and < are encoded. */
const linkSchema = z.url({ protocol: /^https?$/, error: "Use an http:// or https:// link" }).max(2048).transform((s, ctx) => {
  const u = new URL(s);
  if (u.username || u.password) ctx.addIssue({ code: "custom", message: "The link can't contain a user name or password" });
  // Encoding can make it longer than what was sent, and than the column allows.
  else if (u.href.length > 2048) ctx.addIssue({ code: "custom", message: "The link is too long" });
  return u.href;
});

export const deploySchema = z.strictObject({
  service: serviceName,
  version: oneLine(128),
  commit: z.string().regex(/^[0-9a-f]{7,40}$/, "Use 7 to 40 lowercase hexadecimal characters").optional(),
  url: linkSchema.optional(),
});
export type NewDeploy = z.infer<typeof deploySchema>;

export const deploysQuery = z.object({
  hours: z.coerce.number().int().min(1).max(48).default(24), // the latency chart's range
  monitorId: z.uuid().optional(),
});

export const createTokenSchema = z.strictObject({ name: oneLine(100), scope: z.enum(SCOPES).default("deploys:write") });

export const idParam = z.object({ id: z.uuid() });
