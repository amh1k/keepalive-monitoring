import { z } from "zod";

// Zod tries `new Function` otherwise, which the Content-Security-Policy refuses and reports.
z.config({ jitless: true });

/** Mirrors the API's credentialsSchema (passwords are 8–72 UTF-8 bytes for bcrypt). */
const bytes = (s: string) => new TextEncoder().encode(s).length;

export const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address").max(254)),
  password: z
    .string()
    .refine((p) => bytes(p) >= 8, "Use at least 8 characters")
    .refine((p) => bytes(p) <= 72, "Use at most 72 bytes"),
});

export const loginSchema = z.object({
  email: z.string().trim().min(1, "Enter your email address"),
  password: z.string().min(1, "Enter your password").max(1024),
});

export type Credentials = z.infer<typeof credentialsSchema>;
