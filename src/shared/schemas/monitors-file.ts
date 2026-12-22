/** A file of monitors: the management API's own body for each, with a key of the file's, and its channels and probes by name. */
import { z } from "zod";
import { monitorFieldsSchema, monitorInputSchema } from "./monitor.ts";
import { strict } from "./strict.ts";

/** The most monitors one file holds. */
export const monitorsFileMax = 500;
const nameMaxLength = 100;

const name = z.string().trim().min(1).max(nameMaxLength);

export const fileMonitorSchema = monitorInputSchema.safeExtend({
  dependsOn: monitorFieldsSchema.shape.dependsOn.describe(
    "The keys of the monitors in this file it depends on."
  ),
  /** A monitor the file takes over, or renames the key of. */
  id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A monitor that exists: the file takes it over, or gives it this key."
    ),
  key: name.describe(
    "What the file calls it, for as long as it is in the file. A new key is a new monitor."
  ),
});
export type FileMonitor = z.infer<typeof fileMonitorSchema>;

const monitorsFile = z.object({
  monitors: z.array(fileMonitorSchema).max(monitorsFileMax),
  source: name.describe(
    "What the file speaks for, such as `checkout-service`. It changes the monitors of its own source alone."
  ),
});
/** Dropped, a misspelt field of a file would pass unseen. */
export const monitorsFileSchema = strict(monitorsFile);
export type MonitorsFile = z.infer<typeof monitorsFileSchema>;

/** How to apply a file; each is off when left out, and a misspelt one is refused, since `dryRun` misspelt would change what it meant to ask. */
export const applyOptionsSchema = z.strictObject({
  delete: z
    .literal("true")
    .optional()
    .describe(
      "`true` lets the file delete the monitors of its source it no longer holds, and their history. Without it such a file is refused."
    ),
  dryRun: z
    .literal("true")
    .optional()
    .describe("`true` answers what would change and changes nothing."),
});

/** One field a file changes. */
const fieldChangeSchema = z.object({
  field: z.string().describe("The field, a part of `config` after a dot."),
  from: z
    .string()
    .optional()
    .describe("Its value now, as JSON; absent with none."),
  to: z
    .string()
    .optional()
    .describe("The file's value, as JSON; absent with none."),
});
export type FieldChange = z.infer<typeof fieldChangeSchema>;

/** One monitor a file adds, changes or deletes. */
export const monitorChangeSchema = z.object({
  action: z.enum(["create", "update", "delete"]),
  credentials: z
    .enum(["same", "changed", "removed"])
    .optional()
    .describe(
      "Whether the stored credentials are the file's, or `removed` when it has none; never their values."
    ),
  fields: z
    .array(fieldChangeSchema)
    .optional()
    .describe("On an update, each field that changes."),
  id: z.string().optional().describe("Absent for one not made yet."),
  key: z.string(),
  name: z.string(),
  namesake: z
    .object({
      id: z.string(),
      source: z
        .string()
        .optional()
        .describe("The source that manages it; absent for one made by hand."),
    })
    .optional()
    .describe(
      "On a create, a monitor of the same name the file does not name: put its `id` in the file to keep it, unless another source manages it."
    ),
});
export type ManagedChange = z.infer<typeof monitorChangeSchema>;

export const applyRecordSchema = z.object({
  applied: z.boolean().describe("False for a dry run, and with no change."),
  changes: z.array(monitorChangeSchema),
  same: z.int().describe("How many of the file's monitors already match it."),
});
export type ApplyRecord = z.infer<typeof applyRecordSchema>;
