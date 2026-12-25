import { z } from "zod";

export const MONITORS_PER_PAGE = 20;

/** Addresses that could be mistaken for ours, or that the status host may need itself. */
export const RESERVED_SLUGS = new Set([
  "admin", "api", "app", "assets", "kalive", "keepalive", "login", "status", "support", "www", "healthz", "robots",
]);

export const slugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, "Use 3 to 40 lowercase letters, digits and hyphens, not starting or ending with a hyphen")
  .refine((s) => !RESERVED_SLUGS.has(s), "This address is reserved");

/** One line of public text. Postgres can't store NUL, and lone surrogates aren't valid text. */
const publicName = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cs}]*$/u, "Control characters aren't allowed");

export const createPageSchema = z.strictObject({ title: publicName, slug: slugSchema });
export type CreatePage = z.infer<typeof createPageSchema>;

export const updatePageSchema = z.strictObject({
  title: publicName.optional(),
  slug: slugSchema.optional(),
  published: z.boolean().optional(),
});
export type UpdatePage = z.infer<typeof updatePageSchema>;

export const putPageMonitorsSchema = z.strictObject({
  monitors: z
    .array(
      z.strictObject({
        // Lower case, so one id in two spellings is still a duplicate.
        monitorId: z.uuid().transform((s) => s.toLowerCase()),
        /** Left out: the name it has on this page, or the next free "Service N". */
        displayName: publicName.optional(),
      }),
    )
    .max(MONITORS_PER_PAGE)
    .superRefine((ms, ctx) => {
      const seen = new Set<string>();
      ms.forEach((m, i) => {
        if (seen.has(m.monitorId)) ctx.addIssue({ code: "custom", path: [i, "monitorId"], message: "Duplicate monitor" });
        seen.add(m.monitorId);
      });
    }),
});
export type PutPageMonitors = z.infer<typeof putPageMonitorsSchema>;

export const idParam = z.object({ id: z.uuid() });
