import { z } from "zod";

/** Emails are stored trimmed and lowercased and looked up by exact match (D15). */
export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email().max(254));

/** 8–72 UTF-8 bytes: bcrypt ignores everything past byte 72. */
export const passwordSchema = z
  .string()
  .refine((p) => Buffer.byteLength(p, "utf8") >= 8, "Password must be at least 8 bytes")
  .refine((p) => Buffer.byteLength(p, "utf8") <= 72, "Password must be at most 72 bytes");

export const credentialsSchema = z.object({ email: emailSchema, password: passwordSchema });
export type Credentials = z.infer<typeof credentialsSchema>;

export const loginSchema = z.object({ email: emailSchema, password: z.string().max(1024) });

export const forgotSchema = z.object({ email: emailSchema }).strict();
export const resetSchema = z.object({ token: z.string().max(2048), password: passwordSchema }).strict();

/** A signed link's token (lib/links.ts). */
export const tokenSchema = z.object({ token: z.string().min(1).max(2048) });
