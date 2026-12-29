/**
 * The export file (CONTEXT.md "Export", "Import"): `raaqeb-export.jsonl.zst`, JSON Lines compressed with zstd. The
 * first line is the header with the install's configuration, one list per
 * stored table in the table's own columns; each page image follows on a line
 * of its own, so no line outgrows what a reader takes; in the full mode each
 * line after them is one record of history, tagged with its kind and its monitor. The
 * schemas here are codecs: decoding a line gives what storage holds (times
 * in UTC milliseconds, flags as 0 or 1, JSON columns as text, bytes as
 * bytes), and encoding it back gives the file's JSON (times as ISO 8601,
 * flags as booleans, JSON columns as values, bytes as base64). Credentials
 * are in clear in the file and sealed only in storage; the export and
 * import modules move them across.
 */
import { z } from "zod";
import { roles } from "@/shared/domain/roles.ts";
import { localeSchema } from "@/shared/i18n/locale.ts";
import { issueSchema } from "./broken-rule.ts";
import { channelTypeSchema } from "./channel.ts";
import { checkResults } from "./check.ts";
import { calendarSchema, clockSchema, timeZoneSchema } from "./clock.ts";
import { contentOrNoneSchema, contentSchema } from "./content.ts";
import { credentialsSchema } from "./credentials.ts";
import { chartRangeSchema } from "./detail.ts";
import { impactLevelSchema, incidentStageSchema } from "./incident.ts";
import { maintenanceStageSchema, recurrenceSchema } from "./maintenance.ts";
import {
  checkTypeSchema,
  gapLimitSchema,
  monitorConfigSchema,
  monitorEventKinds,
  monitorFieldsSchema,
  pastGapLimitsKept,
} from "./monitor.ts";
import {
  pageAccessModeSchema,
  pageCustomizationSchema,
  pageImageKindSchema,
  subscriptionChannels,
} from "./page.ts";
import { reasonNameSchema } from "./reason.ts";
import { statusLevelSchema } from "./status.ts";
import { subscriptionStatusSchema } from "./subscription.ts";

/** The file's name, which the download carries. */
export const exportFileName = "raaqeb-export.jsonl.zst";

/** Raise it once, when the file's shape first differs from the last release's; until the next release, change this version in place (ADR-0011). */
export const exportVersion = 3;

/** The full mode carries the history after the header; the configuration mode is the header alone. */
export const exportModes = ["full", "configuration"] as const;
export const exportModeSchema = z.enum(exportModes);
export type ExportMode = z.infer<typeof exportModeSchema>;

/** The settings that travel; the rest belong to the install they were set on. */
export const travellingSettings = [
  "install_language",
  "time_zone",
  "clock",
  "calendar",
  "appearance_theme",
  "appearance_font_size",
  "appearance_density",
  "appearance_radius",
  "retention_days",
  "size_budget_bytes",
  "release_check_enabled",
  // Kept with its channel's id, so a restore never makes an admin's email channel carry an owner's reset link.
  "auth_email_channel",
] as const;
export type TravellingSetting = (typeof travellingSettings)[number];

/** A moment: ISO 8601 in the file, UTC milliseconds in storage. */
export const timeCodec = z.codec(
  z.iso.datetime({ offset: true }),
  z.number().int(),
  {
    decode: (text) => Date.parse(text),
    encode: (ms) => new Date(ms).toISOString(),
  }
);

/** A flag: a boolean in the file, 0 or 1 in storage. */
const flagCodec = z.codec(z.boolean(), z.number().int().min(0).max(1), {
  decode: (flag) => (flag ? 1 : 0),
  encode: (stored) => stored === 1,
});

/** What a channel was told of a slow period: a flag, or that nobody knows, which storage writes as 2. */
const toldSlowCodec = z.codec(
  z.union([z.boolean(), z.literal("unsure")]),
  z.number().int().min(0).max(2),
  {
    decode: (told) => (told === "unsure" ? 2 : Number(told)),
    encode: (stored) => (stored === 2 ? "unsure" : stored === 1),
  }
);

/** Bytes: base64 in the file, bytes in storage. */
const bytesCodec = z.codec(z.base64(), z.instanceof(Uint8Array), {
  decode: (text) => Uint8Array.fromBase64(text),
  encode: (bytes) => bytes.toBase64(),
});

/**
 * A JSON column: its value in the file, the value's JSON text in storage.
 * The value is checked against the column's own schema and stored as it
 * came, never as the schema would rewrite it, so the file round-trips.
 */
function jsonTextCodec(schema: z.ZodType) {
  return z.codec(z.json(), z.string(), {
    decode: (value, context) => {
      const fit = schema.safeParse(value);
      for (const issue of fit.error?.issues ?? []) {
        context.issues.push({ ...issue, input: undefined });
      }
      return JSON.stringify(value);
    },
    encode: (text) => JSON.parse(text),
  });
}

const id = z.string().min(1);
const count = z.number().int().min(0);
const plain = z.string();
/** Content: one text per locale, an object in the file and its JSON text in storage; one with no text in any locale refuses the line. */
const content = jsonTextCodec(contentSchema(Number.MAX_SAFE_INTEGER));
/** A maintenance window's or series' message, or an incident update's: the same, where no text in any locale is one without a message. */
const contentOrNone = jsonTextCodec(
  contentOrNoneSchema(Number.MAX_SAFE_INTEGER)
);
/** A monitor's numbers take the bounds its form takes, so an import cannot store one the form would refuse. */
const monitorFields = monitorFieldsSchema.shape;

/** The events a monitor notifies of, or a channel takes. */
const monitorEvents = jsonTextCodec(z.array(z.enum(monitorEventKinds)));

/** A channel's values, or its secret ones: field name to value. */
const channelValuesSchema = z.record(z.string(), z.string());

/** Every stored table the configuration carries, in the order an import writes them, each row in its table's own columns. */
export const configurationSchema = z.object({
  settings: z.array(
    z.object({
      key: z.enum(travellingSettings),
      value: z.codec(z.json(), z.string(), {
        decode: (value) => JSON.stringify(value),
        encode: (stored) => JSON.parse(stored),
      }),
      updatedAt: timeCodec,
    })
  ),
  groups: z.array(z.object({ id, name: plain, createdAt: timeCodec })),
  tags: z.array(z.object({ id, name: plain })),
  channels: z.array(
    z.object({
      id,
      name: plain,
      type: channelTypeSchema,
      config: jsonTextCodec(channelValuesSchema),
      credentials: jsonTextCodec(channelValuesSchema).nullable(),
      locale: localeSchema.nullable(),
      appliesToNew: flagCodec,
      // A file written before a channel could choose has none, and the channel takes every event.
      events: monitorEvents.default(JSON.stringify(monitorEventKinds)),
      createdAt: timeCodec,
      updatedAt: timeCodec,
    })
  ),
  probes: z.array(
    z.object({
      id,
      name: plain,
      /** The probe token's SHA-256, never the token, so a moved install's probes keep working. */
      tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
      createdAt: timeCodec,
      lastSeenAt: timeCodec.nullable(),
      version: plain.nullable(),
      roundTripMs: count.nullable(),
    })
  ),
  monitors: z.array(
    z.object({
      id,
      name: plain,
      description: plain.nullable(),
      checkType: checkTypeSchema,
      target: plain.nullable(),
      config: jsonTextCodec(monitorConfigSchema),
      intervalMs: monitorFields.intervalMs,
      timeoutMs: monitorFields.timeoutMs,
      retries: monitorFields.retries,
      degradedMs: monitorFields.degradedMs.unwrap().nullable(),
      retentionDays: monitorFields.retentionDays.unwrap().nullable(),
      credentials: jsonTextCodec(credentialsSchema).nullable(),
      heartbeatToken: plain.nullable(),
      // A file written before timed runs holds no start.
      heartbeatStartedAt: timeCodec.nullable().default(null),
      events: monitorEvents,
      reminderMs: monitorFields.reminderMs.unwrap().nullable(),
      fromMain: flagCodec,
      confirmations: monitorFields.confirmations.unwrap(),
      // A file written before thresholds has none: one check is enough either way.
      failureThreshold: monitorFields.failureThreshold.unwrap().default(1),
      successThreshold: monitorFields.successThreshold.unwrap().default(1),
      shareCredentials: flagCodec,
      paused: flagCodec,
      pausedAt: timeCodec.nullable(),
      // A file written before a pause could end has none.
      resumeAt: timeCodec.nullable().default(null),
      // Nor one written before a file could manage a monitor.
      source: plain.nullable().default(null),
      sourceKey: plain.nullable().default(null),
      // A file written before Raaqeb kept them has none: its checks are judged by the monitor's present interval.
      pastGapLimits: jsonTextCodec(
        z.array(gapLimitSchema).max(pastGapLimitsKept)
      ).default("[]"),
      groupId: id.nullable(),
      createdAt: timeCodec,
      updatedAt: timeCodec,
    })
  ),
  monitorTags: z.array(z.object({ monitorId: id, tagId: id })),
  // A file written before the export carried what a channel was told says it by its open outages.
  monitorChannels: z.array(
    z.object({
      monitorId: id,
      channelId: id,
      toldDown: flagCodec.default(0),
      toldSlow: toldSlowCodec.default(0),
    })
  ),
  // A file written before the export carried them has none, though its monitors may have depended on each other.
  monitorDependencies: z
    .array(z.object({ monitorId: id, dependsOnId: id }))
    .default([]),
  monitorProbes: z.array(z.object({ monitorId: id, probeId: id })),
  components: z.array(
    z.object({
      id,
      name: content,
      description: content.nullable(),
      status: statusLevelSchema,
      createdAt: timeCodec,
      updatedAt: timeCodec,
    })
  ),
  componentMonitors: z.array(z.object({ componentId: id, monitorId: id })),
  statusPages: z.array(
    z.object({
      id,
      slug: plain,
      title: content,
      locale: localeSchema,
      customDomain: plain.nullable(),
      isDefault: flagCodec,
      // An export written before the switch has none, and its pages were public: they read as published.
      published: flagCodec.default(1),
      // A file written before page access has none: its pages were public. The page password travels as its hash, never in clear.
      access: pageAccessModeSchema.default("public"),
      accessPassword: plain.nullable().default(null),
      accessAddresses: jsonTextCodec(z.array(z.string())).default("[]"),
      customization: jsonTextCodec(pageCustomizationSchema),
      createdAt: timeCodec,
      updatedAt: timeCodec,
    })
  ),
  componentGroups: z.array(
    z.object({ id, pageId: id, name: content, position: count })
  ),
  pageComponents: z.array(
    z.object({
      pageId: id,
      componentId: id,
      groupId: id.nullable(),
      position: count,
    })
  ),
  // A file written before the images had lines of their own carries them here; this version writes none.
  pageImages: z.array(
    z.object({
      pageId: id,
      kind: pageImageKindSchema,
      contentType: plain,
      body: bytesCodec,
      hash: plain,
      updatedAt: timeCodec,
    })
  ),
  incidents: z.array(
    z.object({
      id,
      title: content,
      impact: impactLevelSchema,
      createdAt: timeCodec,
      updatedAt: timeCodec,
      resolvedAt: timeCodec.nullable(),
      // A file written before an incident could say when it began has none.
      beganAt: timeCodec.nullable().default(null),
    })
  ),
  incidentUpdates: z.array(
    z.object({
      id,
      incidentId: id,
      stage: incidentStageSchema,
      message: contentOrNone,
      author: plain,
      createdAt: timeCodec,
    })
  ),
  incidentStatuses: z.array(
    z.object({
      updateId: id,
      componentId: id,
      status: statusLevelSchema,
      // An export written before Raaqeb kept it has none: it reads as unknown.
      statusBefore: statusLevelSchema.nullable().default(null),
    })
  ),
  maintenanceSeries: z.array(
    z.object({
      id,
      title: content,
      message: contentOrNone,
      recurrence: jsonTextCodec(recurrenceSchema),
      // The starts of occurrences cancelled on their own, which an edit of the series keeps cancelled.
      skippedStarts: jsonTextCodec(z.array(z.int())),
      scheduledUntil: timeCodec,
      createdAt: timeCodec,
      updatedAt: timeCodec,
    })
  ),
  maintenanceSeriesComponents: z.array(
    z.object({ seriesId: id, componentId: id })
  ),
  maintenanceWindows: z.array(
    z.object({
      id,
      title: content,
      message: contentOrNone,
      startsAt: timeCodec,
      endsAt: timeCodec,
      stage: maintenanceStageSchema,
      createdAt: timeCodec,
      updatedAt: timeCodec,
      seriesId: id.nullable(),
      seriesStartsAt: timeCodec.nullable(),
    })
  ),
  maintenanceComponents: z.array(z.object({ windowId: id, componentId: id })),
  subscriptions: z.array(
    z.object({
      id,
      pageId: id,
      channel: z.enum(subscriptionChannels),
      // The email address, or the SHA-256 of the webhook's URL, which an import computes again.
      address: plain,
      // The webhook's URL, in clear in the file.
      credentials: plain.nullable(),
      locale: localeSchema,
      token: plain,
      status: subscriptionStatusSchema,
      requestedAt: timeCodec,
      confirmedAt: timeCodec.nullable(),
      createdAt: timeCodec,
    })
  ),
  // The accounts without their credentials, sessions or second step (CONTEXT.md "Export"); a file written before them carries none.
  operatorAccounts: z
    .array(
      z.object({
        id,
        name: plain,
        email: z.email(),
        emailVerified: flagCodec,
        role: z.enum(roles),
        deactivatedAt: timeCodec.nullable(),
        language: localeSchema.nullable(),
        timeZone: timeZoneSchema.nullable(),
        clock: clockSchema.nullable(),
        calendar: calendarSchema.nullable(),
        createdAt: timeCodec,
        updatedAt: timeCodec,
      })
    )
    .default([]),
  // The audit log (CONTEXT.md "Audit entry"), each entry's detail as its stored JSON text; a file written before it carries none.
  auditEntries: z
    .array(
      z.object({
        id,
        at: timeCodec,
        actorId: id.nullable(),
        actorEmail: plain.nullable(),
        action: plain,
        targetId: plain.nullable(),
        detail: plain,
        address: plain.nullable(),
      })
    )
    .default([]),
});

/** The configuration as storage holds it: what `configurationSchema` decodes to. */
export type Configuration = z.output<typeof configurationSchema>;
/** The stored tables a configuration lists in their own columns; the accounts and the audit log are read and written apart. */
export type ConfigurationTable = Exclude<
  keyof Configuration,
  "auditEntries" | "operatorAccounts"
>;

/** The first line of the file. */
export const headerSchema = z.object({
  raaqeb: z.literal("export"),
  version: z.literal(exportVersion),
  mode: exportModeSchema,
  exportedAt: timeCodec,
  /** The names of the monitors that could not be read when the file was made, which it leaves out. A file written before it named them has none. */
  leftOut: z.array(plain).default([]),
  configuration: configurationSchema,
});
export type Header = z.output<typeof headerSchema>;

/** The first version whose file says which channels were told of an outage that goes on. */
export const toldSinceVersion = 3;

/** Version 2 only lacks optional fields added since; version 1 needs converting. */
export const readableExportVersions: readonly number[] = [1, 2, exportVersion];

/**
 * Version 2 reads as it is; version 1 is filled in as the migrations fill a stored install.
 * A line that is neither comes back as it came, for the header's schema to refuse.
 */
export function fromEarlierVersion(first: unknown): unknown {
  const second = version2Schema.safeParse(first);
  if (second.success) {
    return { ...second.data, version: exportVersion };
  }
  const parsed = version1Schema.safeParse(first);
  if (!parsed.success) {
    return first;
  }
  const { configuration } = parsed.data;
  return {
    ...parsed.data,
    configuration: {
      ...configuration,
      maintenanceSeries: [],
      maintenanceSeriesComponents: [],
      monitorProbes: [],
      monitors: configuration.monitors.map((monitor) => ({
        ...monitor,
        confirmations: 1,
        events: withDomainExpiring(monitor.events),
        fromMain: true,
        shareCredentials: false,
      })),
      probes: [],
      settings: withAuthEmailChannel(
        configuration.settings,
        configuration.channels,
        parsed.data.exportedAt
      ),
      maintenanceWindows: configuration.maintenanceWindows.map((window) => ({
        ...window,
        seriesId: null,
        seriesStartsAt: null,
      })),
    },
    version: exportVersion,
  };
}

function withDomainExpiring(events: unknown): unknown {
  return Array.isArray(events) &&
    events.length > 0 &&
    !events.includes("domain_expiring")
    ? [...events, "domain_expiring"]
    : events;
}

/** A version 1 file carries no sign-in mail choice; its one operator made every channel, so its oldest email channel is theirs, as an upgrade keeps it. */
function withAuthEmailChannel(
  settings: { key: unknown }[],
  channels: { createdAt: unknown; id: unknown; type: unknown }[],
  exportedAt: unknown
): unknown[] {
  const [oldest] = channels
    .filter((channel) => channel.type === "email")
    .toSorted(
      (a, b) =>
        String(a.createdAt).localeCompare(String(b.createdAt)) ||
        String(a.id).localeCompare(String(b.id))
    );
  return oldest === undefined ||
    settings.some((row) => row.key === "auth_email_channel")
    ? settings
    : [
        ...settings,
        { key: "auth_email_channel", updatedAt: exportedAt, value: oldest.id },
      ];
}

/** A version 2 first line; the header's schema checks the rest. */
const version2Schema = z.looseObject({ version: z.literal(2) });

/** Just enough of a version 1 first line to rewrite it; the header's schema checks the rest. */
const version1Schema = z.looseObject({
  configuration: z.looseObject({
    channels: z.array(
      z.looseObject({
        createdAt: z.unknown(),
        id: z.unknown(),
        type: z.unknown(),
      })
    ),
    maintenanceWindows: z.array(z.looseObject({})),
    monitors: z.array(z.looseObject({})),
    settings: z.array(z.looseObject({ key: z.unknown() })),
  }),
  exportedAt: z.unknown(),
  version: z.literal(1),
});

/** The version a first line names, read before the rest of it, so a file of another version is refused as such. */
export const versionProbeSchema = z.object({
  raaqeb: z.literal("export"),
  version: z.number(),
});

const rollupFields = {
  monitor: id,
  at: timeCodec,
  checks: count,
  observedMs: count,
  averageMs: count.nullable(),
  minMs: count.nullable(),
  maxMs: count.nullable(),
  failed: count,
  degraded: count,
};

/** One line after the header: a page image, the monitors a maintenance window covered, or a line of history: a check (sealed days decoded), an hourly or daily rollup, or an outage. */
export const recordSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("image"),
    page: id,
    image: pageImageKindSchema,
    contentType: plain,
    body: bytesCodec,
    hash: plain,
    updatedAt: timeCodec,
  }),
  z.object({
    kind: z.literal("cover"),
    window: id,
    endsAt: timeCodec,
    spans: z.array(
      z
        .object({ from: timeCodec, to: timeCodec, monitors: z.array(id) })
        .refine(({ from, to }) => from < to)
    ),
  }),
  z.object({
    kind: z.literal("check"),
    monitor: id,
    at: timeCodec,
    result: z.enum(checkResults),
    responseMs: count.nullable(),
    statusCode: count.nullable(),
    reason: reasonNameSchema,
    attempts: count,
    bytes: count,
  }),
  z.object({ kind: z.literal("hourly"), ...rollupFields }),
  z.object({ kind: z.literal("daily"), ...rollupFields }),
  z.object({
    kind: z.literal("outage"),
    monitor: id,
    startedAt: timeCodec,
    endedAt: timeCodec.nullable(),
    reason: reasonNameSchema,
    // An export written before Raaqeb kept it has none: the outage reads as not acknowledged.
    acknowledgedAt: timeCodec.nullable().default(null),
    announcedAt: timeCodec.nullable(),
  }),
]);
export type ExportRecord = z.output<typeof recordSchema>;

/** An outage from a file older than announcements was told when it opened; a null is one nobody was told of yet. */
export function fromEarlierRecord(record: unknown): unknown {
  const outage = earlierOutageSchema.safeParse(record);
  return outage.success
    ? { ...outage.data, announcedAt: outage.data.startedAt }
    : record;
}
const earlierOutageSchema = z.looseObject({
  announcedAt: z.undefined().optional(),
  kind: z.literal("outage"),
  startedAt: z.string(),
});
/** A line of one monitor's history: every record but a page image and a cover. */
export type HistoryRecord = Exclude<ExportRecord, { kind: "cover" | "image" }>;

/** Why an import was refused. */
export const importRefusals = [
  "not_empty",
  "invalid",
  "version",
  "line_too_large",
  "unavailable",
] as const;
export type ImportRefusal = (typeof importRefusals)[number];

/** What `POST /admin/import` answers: what was imported, or why nothing was, with the line that failed when one did. */
export const importAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    /** The names of the monitors the file says it leaves out; absent when it names none. */
    leftOut: z.array(z.string()).optional(),
    monitors: count,
    pages: count,
    records: count,
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(importRefusals),
    /** The first part of the configuration that was refused, and the rule it broke. */
    issue: issueSchema.optional(),
    line: z.number().int().min(1).optional(),
  }),
]);
export type ImportAnswer = z.infer<typeof importAnswerSchema>;

/** The download of one monitor's history: the export's records of it over one of the chart's ranges. */
export const historyDownloadSearchSchema = z.object({
  from: z.coerce.number().int().nonnegative().optional().catch(undefined),
  range: chartRangeSchema.catch("24h"),
  to: z.coerce.number().int().nonnegative().optional().catch(undefined),
});
