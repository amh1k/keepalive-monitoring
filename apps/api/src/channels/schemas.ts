import { z } from "zod";
import { channelConfigSchemas } from "../lib/channels.js";

const name = z.string().trim().min(1).max(100);

export const createChannelSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("DISCORD"), name, config: channelConfigSchemas.DISCORD }),
  z.strictObject({ type: z.literal("SLACK"), name, config: channelConfigSchemas.SLACK }),
  z.strictObject({ type: z.literal("EMAIL"), name, config: channelConfigSchemas.EMAIL }),
  z.strictObject({ type: z.literal("WEBHOOK"), name, config: channelConfigSchemas.WEBHOOK }),
]);
export type CreateChannel = z.infer<typeof createChannelSchema>;

/** The config is checked against the channel's own type in the service. */
export const updateChannelSchema = z.strictObject({
  name: name.optional(),
  enabled: z.boolean().optional(),
  config: z.strictObject({ url: z.string().optional(), to: z.string().optional() }).optional(),
});
export type UpdateChannel = z.infer<typeof updateChannelSchema>;

export const policyEvent = z.enum(["DOWN", "RECOVERED", "CERT_EXPIRY", "REGRESSION"]);

export const putPoliciesSchema = z.strictObject({
  policies: z
    .array(
      z.strictObject({
        channelId: z.uuid(),
        events: z.array(policyEvent).min(1).max(4).refine((e) => new Set(e).size === e.length, "Duplicate events"),
      }),
    )
    .max(10)
    .superRefine((ps, ctx) => {
      const seen = new Set<string>();
      ps.forEach((p, i) => {
        if (seen.has(p.channelId)) ctx.addIssue({ code: "custom", path: [i, "channelId"], message: "Duplicate channel" });
        seen.add(p.channelId);
      });
    }),
});
export type PutPolicies = z.infer<typeof putPoliciesSchema>;

export const idParam = z.object({ id: z.uuid() });
export const deliveriesQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) });
export const verifySchema = z.strictObject({ token: z.string().min(1).max(2048) });
