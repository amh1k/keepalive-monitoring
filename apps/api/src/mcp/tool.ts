import type { z } from "zod";

type Annotations = { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };

/** Adds one tool to the server of a request. server.ts makes it. */
export type AddTool = <I extends z.ZodObject, O extends z.ZodObject>(
  t: { name: string; title: string; description: string; annotations: Annotations; input: I; output: O },
  run: (input: z.infer<I>) => Promise<z.infer<O>>,
) => void;

export const READS: Annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
