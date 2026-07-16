import z from "zod";
const emailSchema = z
    .string("Email is reqired")
    .trim()
    .email("Invalid email format");
const passwordSchema = z
    .string("Password is required")
    .min(3, "Password must be at least 8 characters long")
    .max(100, "Password is too long");
export const registerSchema = z.object({
    body: z.object({
        email: emailSchema,
        password: passwordSchema,
    }),
});
export const loginSchema = z.object({
    body: z.object({
        email: emailSchema,
        password: z.string().min(1, "Password is required"),
    }),
});
