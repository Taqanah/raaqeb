/** A record the management API answered, taken back as an input: one reading of it for the save and for what judges the save. */
import type { z } from "zod";
import {
  monitorDetailSchema,
  monitorItemSchema,
} from "@/shared/api/records.ts";
import { monitorInputSchema } from "@/shared/schemas/monitor.ts";

/** The body without what the read answers beside the input, its id for one, so an input that refuses an unknown key takes it. */
export function sentBack(
  body: unknown,
  input: z.ZodObject,
  ...reads: readonly z.ZodObject[]
): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return body;
  }
  const has = (schema: z.ZodObject, key: string) =>
    Object.hasOwn(schema.shape, key);
  return Object.fromEntries(
    Object.entries(body).filter(
      ([key]) => has(input, key) || !reads.some((read) => has(read, key))
    )
  );
}

/** A stored monitor's body, which may be one a read or the list answered. */
export const sentMonitor = (body: unknown): unknown =>
  sentBack(body, monitorInputSchema, monitorItemSchema, monitorDetailSchema);
