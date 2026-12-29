/**
 * The Postgres schema. Mirrors schema/sqlite.ts table for table and
 * column for column; schema/parity.test.ts fails when the two drift. A
 * millisecond timestamp needs 64 bits, so it is `bigint` here and `integer`
 * on SQLite, whose integers are 64-bit.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * A millisecond timestamp: a Date in code, a bigint in the table. Drizzle's
 * own `bigint` has no Date mode, and Better Auth's adapter hands Dates in and
 * expects them back, so this is the SQLite `timestamp_ms` mode by hand. The
 * driver answers a bigint as a BigInt.
 */
const millis = customType<{ data: Date; driverData: number | bigint | string }>(
  {
    dataType: () => "bigint",
    fromDriver: (value) => new Date(Number(value)),
    toDriver: (value) => value.getTime(),
  }
);

/** Bytes in, bytes out; the sealed day and the capture body. */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

/** A boolean stored as 0 or 1, as SQLite's `boolean` mode does. */
const flag = customType<{ data: boolean; driverData: number }>({
  dataType: () => "integer",
  fromDriver: (value) => value !== 0,
  toDriver: (value) => (value ? 1 : 0),
});

/** One row per setting (CONTEXT.md "Setting"): the value is JSON text parsed with Zod at the edge. */
export const settings = pgTable("settings", {
  key: text().primaryKey(),
  value: text().notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/** The change counter (CONTEXT.md): one row, id 1, seeded by the first migration. */
export const changeCounter = pgTable("change_counter", {
  id: integer().primaryKey(),
  value: integer().notNull(),
});

// Better Auth's four core tables, prefixed auth_ and written in the
// repo's column conventions. The property names are Better Auth's field names;
// the adapter maps them onto the snake_case columns. The user table holds
// the operator accounts (CONTEXT.md), with Raaqeb's own fields beside Better
// Auth's: the role, deactivation, the last sign-in and the preferences.

/** One operator account's identity row. */
export const authUser = pgTable("auth_user", {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull().unique(),
  emailVerified: flag("email_verified").notNull(),
  image: text(),
  // The two-factor plugin's flag: the second step is on for this account.
  twoFactorEnabled: flag("two_factor_enabled").notNull().default(sql`0`),
  createdAt: millis("created_at").notNull(),
  updatedAt: millis("updated_at").notNull(),
  // CONTEXT.md "Role"; the migration made the account that existed before roles its owner.
  role: text().notNull().default("viewer"),
  // Set while the account is deactivated (CONTEXT.md "Deactivated").
  deactivatedAt: millis("deactivated_at"),
  lastSignInAt: millis("last_sign_in_at"),
  // The operator's own overrides of the install's language, zone, clock and calendar; none follows the install.
  language: text(),
  timeZone: text("time_zone"),
  clock: text(),
  calendar: text(),
});

/** One signed-in browser; 7 days, refreshed daily. */
export const authSession = pgTable(
  "auth_session",
  {
    id: text().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    token: text().notNull().unique(),
    expiresAt: millis("expires_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    // How the session signed in: `password` or `oidc`, the identity provider, whose own checks stand for a second step.
    method: text(),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [index("auth_session_user_id").on(table.userId)]
);

/** The credential account holding the Argon2id hash; the other columns are Better Auth's OAuth shape, unused in v1. */
export const authAccount = pgTable(
  "auth_account",
  {
    id: text().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    accessTokenExpiresAt: millis("access_token_expires_at"),
    refreshTokenExpiresAt: millis("refresh_token_expires_at"),
    scope: text(),
    idToken: text("id_token"),
    password: text(),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [index("auth_account_user_id").on(table.userId)]
);

/** One-time codes (hashed), Better Auth's core reset token, the pending second step and the trusted browsers. */
export const authVerification = pgTable(
  "auth_verification",
  {
    id: text().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: millis("expires_at").notNull(),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [index("auth_verification_identifier").on(table.identifier)]
);

/**
 * The two-factor plugin's own table, in its shape: the
 * authenticator app's secret and backup codes, both encrypted, one row per
 * account, unverified until the app's first code is entered.
 */
export const authTwoFactor = pgTable(
  "auth_two_factor",
  {
    id: text().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    secret: text().notNull(),
    backupCodes: text("backup_codes").notNull(),
    verified: flag("verified").notNull().default(sql`1`),
    failedVerificationCount: integer("failed_verification_count")
      .notNull()
      .default(0),
    lockedUntil: millis("locked_until"),
  },
  (table) => [index("auth_two_factor_user_id").on(table.userId)]
);

/** An invitation (CONTEXT.md): one per address, its link's token kept as its SHA-256 only. */
export const invitations = pgTable("invitations", {
  id: text().primaryKey(),
  email: text().notNull().unique(),
  role: text().notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  invitedBy: text("invited_by").references(() => authUser.id, {
    onDelete: "set null",
  }),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
});

/** An API key (CONTEXT.md): its secret kept as its SHA-256 only, gone with its account. */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: text().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    name: text().notNull(),
    role: text().notNull(),
    /** 1 for an agent's key, which never deletes or publishes. */
    agent: integer().notNull().default(0),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }),
    lastUsedAt: bigint("last_used_at", { mode: "number" }),
    lastUsedAddress: text("last_used_address"),
  },
  (table) => [index("api_keys_account_id").on(table.accountId)]
);

/** One audit entry (CONTEXT.md "Audit entry"): who did what to what, from where, when. Written once, deleted only past retention. The actor's email is kept beside the id, so a removed account's entries still name it. */
export const auditEntries = pgTable(
  "audit_entries",
  {
    id: text().primaryKey(),
    at: bigint({ mode: "number" }).notNull(),
    actorId: text("actor_id"),
    actorEmail: text("actor_email"),
    action: text().notNull(),
    targetId: text("target_id"),
    detail: text().notNull(),
    address: text(),
  },
  (table) => [index("audit_entries_at").on(table.at)]
);

// Monitors, groups and tags (CONTEXT.md "Group", "Tag"). The
// check-type part of a monitor is JSON text parsed by shared/schemas/monitor.ts;
// the columns are what the list, the scheduler and the filters read by name.

/** A folder a monitor belongs to, one level deep (CONTEXT.md "Group"). */
export const groups = pgTable("groups", {
  id: text().primaryKey(),
  name: text().notNull().unique(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});

/** One thing Raaqeb watches (CONTEXT.md "Monitor"); the schedule in milliseconds, paused as a flag. */
export const monitors = pgTable(
  "monitors",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    description: text(),
    checkType: text("check_type").notNull(),
    target: text(),
    config: text().notNull(),
    intervalMs: integer("interval_ms").notNull(),
    timeoutMs: integer("timeout_ms").notNull(),
    retries: integer().notNull(),
    degradedMs: integer("degraded_ms"),
    /** Days of check history; null follows the install default. */
    retentionDays: integer("retention_days"),
    /** The HTTP credentials as one install-key ciphertext; null when there are none. */
    credentials: text(),
    /** A heartbeat monitor's token, in its unique URL; null for every other check type. */
    heartbeatToken: text("heartbeat_token"),
    /** When the job said it started, until it says it ended. */
    heartbeatStartedAt: bigint("heartbeat_started_at", { mode: "number" }),
    /** The monitor events that notify its channels, as a JSON array of their names; the monitors there were got all five, and domain expiring after them when it came. */
    events: text()
      .notNull()
      .default(
        '["down","recovered","degraded_started","degraded_ended","certificate_expiring"]'
      ),
    /** How often a reminder repeats "still down"; null is off. */
    reminderMs: integer("reminder_ms"),
    /** Whether the main location checks it (CONTEXT.md "Main location"); the probes it is checked from are monitor_probes rows. */
    fromMain: flag("from_main").notNull().default(sql`1`),
    /** How many of its locations must see it down (CONTEXT.md "Confirmation count"). */
    confirmations: integer().notNull().default(1),
    failureThreshold: integer("failure_threshold").notNull().default(1),
    successThreshold: integer("success_threshold").notNull().default(1),
    /** Whether its sealed credentials travel to its probes; never by default. */
    shareCredentials: flag("share_credentials").notNull().default(sql`0`),
    paused: flag("paused").notNull(),
    /** When the monitor was paused; null while it runs. */
    pausedAt: bigint("paused_at", { mode: "number" }),
    /** When a pause with an end resumes the monitor by itself; null while it runs and for a pause with none. */
    resumeAt: bigint("resume_at", { mode: "number" }),
    /** The file that manages it and its key there; both null for one made by hand. */
    source: text(),
    sourceKey: text("source_key"),
    /** The gap limits it had before its present one, as a JSON array. */
    pastGapLimits: text("past_gap_limits").notNull().default("[]"),
    groupId: text("group_id").references(() => groups.id, {
      onDelete: "set null",
    }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("monitors_group_id").on(table.groupId),
    // An index, not a column constraint: SQLite cannot add a UNIQUE column in place, and drizzle-kit's table rebuild would cascade-delete the history inside the migration's transaction.
    uniqueIndex("monitors_heartbeat_token").on(table.heartbeatToken),
    uniqueIndex("monitors_source_key").on(table.source, table.sourceKey),
  ]
);

/** A free label attached to any number of monitors (CONTEXT.md "Tag"). */
export const tags = pgTable("tags", {
  id: text().primaryKey(),
  name: text().notNull().unique(),
});

/** Which tags a monitor carries. */
export const monitorTags = pgTable(
  "monitor_tags",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.monitorId, table.tagId] }),
    index("monitor_tags_tag_id").on(table.tagId),
  ]
);

// Check history (CONTEXT.md "Head table", "Failure detail", "Capture"). The head table's composite key sits over a plain heap here;
// SQLite's is WITHOUT ROWID. The detail and the
// capture share the key but not a foreign key to the head row: sealing moves
// the head row out while they stay for the raw window.

/** One check as the head table stores it: the result, the reason code and the numbers. */
export const checks = pgTable(
  "checks",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    result: integer().notNull(),
    responseMs: integer("response_ms"),
    statusCode: integer("status_code"),
    reason: integer().notNull(),
    attempts: integer().notNull(),
    bytes: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.monitorId, table.startedAt] })]
);

/** The record beside a down check: the failed assertion, the reason's parameters and the raw error, JSON text and text. */
export const failureDetails = pgTable(
  "failure_details",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    assertion: text(),
    params: text().notNull(),
    error: text(),
  },
  (table) => [primaryKey({ columns: [table.monitorId, table.startedAt] })]
);

/** The response headers as JSON text and the first 4 KB of the body as bytes, when the capture mode kept them. */
export const captures = pgTable(
  "captures",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    headers: text().notNull(),
    body: bytea().notNull(),
  },
  (table) => [primaryKey({ columns: [table.monitorId, table.startedAt] })]
);

/** What Raaqeb knows about the current certificate of an HTTPS monitor or a TCP monitor over TLS (CONTEXT.md "Certificate record"): one row per monitor, replaced when the fingerprint changes. */
export const certificateRecords = pgTable("certificate_records", {
  monitorId: text("monitor_id")
    .primaryKey()
    .references(() => monitors.id, { onDelete: "cascade" }),
  subject: text().notNull(),
  issuer: text().notNull(),
  validFrom: bigint("valid_from", { mode: "number" }).notNull(),
  validTo: bigint("valid_to", { mode: "number" }).notNull(),
  names: text().notNull(),
  fingerprint: text().notNull(),
  lastSeenAt: bigint("last_seen_at", { mode: "number" }).notNull(),
  /** The last warning sent for this certificate: 0 none, 1 at the threshold, 2 at 1 day; plus 3 times the same for the intermediate, 0 to 8 in all. A new certificate starts its own part at 0. */
  warned: integer().notNull().default(0),
  /** The intermediate certificate sent beside it that expires first; none when the server sends none. */
  intermediateSubject: text("intermediate_subject"),
  intermediateValidFrom: bigint("intermediate_valid_from", { mode: "number" }),
  intermediateValidTo: bigint("intermediate_valid_to", { mode: "number" }),
});

/** What Raaqeb knows about the registration of the domain an HTTP, TCP or DNS monitor's host is in (CONTEXT.md "Domain registration"): one row per monitor, replaced at each read. */
export const domainRegistrations = pgTable("domain_registrations", {
  monitorId: text("monitor_id")
    .primaryKey()
    .references(() => monitors.id, { onDelete: "cascade" }),
  /** The registered domain the registry answered for; none when no registry named one. */
  domain: text(),
  /** None when no expiry date could be read. */
  expiresAt: bigint("expires_at", { mode: "number" }),
  readAt: bigint("read_at", { mode: "number" }).notNull(),
  /** 1 once the warning went for this expiry date; a new date starts at 0. */
  warned: integer().notNull().default(0),
});

/** One monitor being down (CONTEXT.md "Outage"): opened by the first confirmed down check, closed by the first recovered one, never deleted by retention. */
export const outages = pgTable(
  "outages",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
    reason: integer().notNull(),
    /** When the operator acknowledged the outage, which stops its reminders; none until then. */
    acknowledgedAt: bigint("acknowledged_at", { mode: "number" }),
    /** When its down notification was let through to the monitor's channels; none while a maintenance window or a monitor it depends on has held it since it opened. */
    announcedAt: bigint("announced_at", { mode: "number" }),
  },
  (table) => [primaryKey({ columns: [table.monitorId, table.startedAt] })]
);

/** One incoming call to a heartbeat monitor's unique URL (CONTEXT.md "Heartbeat"): when it arrived, from which address, and, for a call that reported failure, its exit code and short message. Each monitor keeps its latest hundred. */
export const heartbeats = pgTable(
  "heartbeats",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    arrivedAt: bigint("arrived_at", { mode: "number" }).notNull(),
    sourceIp: text("source_ip"),
    failed: integer("failed").notNull().default(0),
    exitCode: integer("exit_code"),
    message: text("message"),
    /** How long the job ran, in milliseconds, when the call said or its start is known. */
    durationMs: integer("duration_ms"),
  },
  (table) => [primaryKey({ columns: [table.monitorId, table.arrivedAt] })]
);

/** One open alert of an external alert monitor (CONTEXT.md "Alert"): the key that tells it from the monitor's other alerts, empty when the monitor reads none, when the call that opened it arrived and the tool's own words. The call that closes it deletes the row, so a monitor with a row is down. */
export const alerts = pgTable(
  "alerts",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    alertKey: text("alert_key").notNull(),
    openedAt: bigint("opened_at", { mode: "number" }).notNull(),
    message: text("message"),
  },
  (table) => [primaryKey({ columns: [table.monitorId, table.alertKey] })]
);

// Sealed days and rollups (CONTEXT.md "Sealed day", "Rollup"). The nightly sealing job moves each closed UTC day of a monitor out
// of the head table into one sealed day, the packed and compressed chunk,
// and writes that day's hourly and daily rollups from the same checks.
// Observed time is in milliseconds, like every duration here.

/** One closed UTC day of one monitor's checks: the chunk (storage/chunk.ts) with the day's check count and observed time beside it. */
export const sealedDays = pgTable(
  "sealed_days",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    day: bigint("day", { mode: "number" }).notNull(),
    checks: integer().notNull(),
    observedMs: integer("observed_ms").notNull(),
    chunk: bytea().notNull(),
  },
  (table) => [primaryKey({ columns: [table.monitorId, table.day] })]
);

/** One UTC hour of one monitor's checks summed: the response times are of its up and degraded checks, none when it had none. */
export const hourlyRollups = pgTable(
  "hourly_rollups",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    hour: bigint("hour", { mode: "number" }).notNull(),
    checks: integer().notNull(),
    observedMs: integer("observed_ms").notNull(),
    averageMs: integer("average_ms"),
    minMs: integer("min_ms"),
    maxMs: integer("max_ms"),
    failed: integer().notNull(),
    degraded: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.monitorId, table.hour] })]
);

/** One UTC day of one monitor's checks summed, as the hourly rollup is. */
export const dailyRollups = pgTable(
  "daily_rollups",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    day: bigint("day", { mode: "number" }).notNull(),
    checks: integer().notNull(),
    observedMs: integer("observed_ms").notNull(),
    averageMs: integer("average_ms"),
    minMs: integer("min_ms"),
    maxMs: integer("max_ms"),
    failed: integer().notNull(),
    degraded: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.monitorId, table.day] })]
);

// Notification channels and the queue (CONTEXT.md "Notification channel",
// "Operator notification", "Subscriber notification").
// A channel keeps the values of its fields that are not secret as JSON text
// and its secret ones as one install-key ciphertext. One table is both the
// queue and the recent sends, of channels and of subscriptions alike: a
// pending row waits for its next attempt, a finished one records how it
// went, each channel keeps its newest fifty finished rows and each
// subscription its newest two.

/** A destination the install owns: its type, its fields, its channel language (null follows the install language) and whether new monitors start with it. */
export const channels = pgTable("channels", {
  id: text().primaryKey(),
  name: text().notNull(),
  type: text().notNull(),
  config: text().notNull(),
  /** The secret fields as one install-key ciphertext; null when the type has none. */
  credentials: text(),
  locale: text(),
  appliesToNew: flag("applies_to_new").notNull(),
  /** The monitor events it takes, as a JSON array of their names. */
  events: text()
    .notNull()
    .default(
      '["down","recovered","degraded_started","degraded_ended","certificate_expiring","domain_expiring"]'
    ),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/** Which channels a monitor selects. */
export const monitorChannels = pgTable(
  "monitor_channels",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    /** 1 while the last thing the channel took of the monitor's outages is a down one with no end; also when it takes none, so an end is still owed. */
    toldDown: integer("told_down").notNull().default(0),
    /** It holds a slow period's start with no end: its end is owed. 2 when nobody knows, since one of the two may have arrived. */
    toldSlow: integer("told_slow").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.monitorId, table.channelId] }),
    index("monitor_channels_channel_id").on(table.channelId),
  ]
);

/** A probe (CONTEXT.md "Probe"): its name, the SHA-256 of its probe token, and what its last contact said, written at most every 30 seconds. */
export const probes = pgTable(
  "probes",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    tokenHash: text("token_hash").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    lastSeenAt: bigint("last_seen_at", { mode: "number" }),
    version: text(),
    roundTripMs: integer("round_trip_ms"),
  },
  (table) => [uniqueIndex("probes_token_hash").on(table.tokenHash)]
);

/** The monitors a monitor depends on (CONTEXT.md "Dependency"): while one of them is down, the dependent's operator notifications are held. */
export const monitorDependencies = pgTable(
  "monitor_dependencies",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    dependsOnId: text("depends_on_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.monitorId, table.dependsOnId] }),
    index("monitor_dependencies_depends_on_id").on(table.dependsOnId),
  ]
);

/** The probes a monitor is checked from. */
export const monitorProbes = pgTable(
  "monitor_probes",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    probeId: text("probe_id")
      .notNull()
      .references(() => probes.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.monitorId, table.probeId] }),
    index("monitor_probes_probe_id").on(table.probeId),
  ]
);

/** One notification for one channel or one subscription, never both: its payload, where it stands, and the last attempt's failure as a reason code with its parameters and text. */
export const notifications = pgTable(
  "notifications",
  {
    id: text().primaryKey(),
    channelId: text("channel_id").references(() => channels.id, {
      onDelete: "cascade",
    }),
    subscriptionId: text("subscription_id").references(() => subscriptions.id, {
      onDelete: "cascade",
    }),
    kind: text().notNull(),
    payload: text().notNull(),
    status: text().notNull(),
    attempts: integer().notNull(),
    queuedAt: bigint("queued_at", { mode: "number" }).notNull(),
    nextAttemptAt: bigint("next_attempt_at", { mode: "number" }),
    finishedAt: bigint("finished_at", { mode: "number" }),
    reason: integer(),
    failure: text(),
    /** The monitor whose state it tells: at most one such waits for each channel, monitor and topic. */
    monitorId: text("monitor_id"),
    /** What of that state: `down` for an outage, its reminder and its end. */
    topic: text(),
    /** When its receiver first refused it, or the message it took the place of; its place in the line says nothing of that. */
    failingSince: bigint("failing_since", { mode: "number" }),
  },
  (table) => [
    index("notifications_due").on(table.status, table.nextAttemptAt),
    index("notifications_channel").on(table.channelId, table.queuedAt),
    index("notifications_subscription").on(
      table.subscriptionId,
      table.queuedAt
    ),
    uniqueIndex("notifications_waiting")
      .on(table.channelId, table.monitorId, table.topic)
      .where(
        sql`${table.status} = 'pending' AND ${table.monitorId} IS NOT NULL`
      ),
    check(
      "notifications_target",
      sql`(${table.channelId} IS NULL) <> (${table.subscriptionId} IS NULL)`
    ),
  ]
);

// Components and status pages (CONTEXT.md "Component", "Link", "Status
// page", "Component group"). A component belongs to the
// install; a page shows components in its own order and groups, one level
// deep, groups and ungrouped components sharing one top-level order. A
// page's customization is one JSON text value parsed by
// shared/schemas/page.ts; its logo, favicon and cover are rows of their
// own, so reading a page never reads an image.

/** Something the install reports on: its hand-set status, which counts only while no monitor is linked. */
export const components = pgTable("components", {
  id: text().primaryKey(),
  name: text().notNull(),
  description: text(),
  status: text().notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/** Which monitors drive a component's status (CONTEXT.md "Link"). */
export const componentMonitors = pgTable(
  "component_monitors",
  {
    componentId: text("component_id")
      .notNull()
      .references(() => components.id, { onDelete: "cascade" }),
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.componentId, table.monitorId] }),
    index("component_monitors_monitor_id").on(table.monitorId),
  ]
);

/** A public page: its slug, page language, custom domain, whether it is the default, whether it is published, its access, and its customization as JSON text. */
export const statusPages = pgTable(
  "status_pages",
  {
    id: text().primaryKey(),
    slug: text().notNull().unique(),
    title: text().notNull(),
    locale: text().notNull(),
    customDomain: text("custom_domain").unique(),
    isDefault: flag("is_default").notNull(),
    // Public only once published; a new page starts unpublished, and the migration published the pages that existed.
    published: flag("published").notNull().default(sql`0`),
    // Who may see it once published (CONTEXT.md "Page access"); the page password as its Argon2id hash, kept in password mode alone; the allowed addresses as JSON text.
    access: text().notNull().default("public"),
    accessPassword: text("access_password"),
    accessAddresses: text("access_addresses").notNull().default("[]"),
    customization: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    // At most one default page: the database refuses a second.
    uniqueIndex("status_pages_default")
      .on(table.isDefault)
      .where(sql`"is_default" = 1`),
  ]
);

/** A one-level folder of components on one page, placed in the page's top-level order. */
export const componentGroups = pgTable(
  "component_groups",
  {
    id: text().primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPages.id, { onDelete: "cascade" }),
    name: text().notNull(),
    position: integer().notNull(),
  },
  (table) => [index("component_groups_page_id").on(table.pageId)]
);

/** A component a page shows: in a group ordered inside it, or at the top level in the order groups share. */
export const pageComponents = pgTable(
  "page_components",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => statusPages.id, { onDelete: "cascade" }),
    componentId: text("component_id")
      .notNull()
      .references(() => components.id, { onDelete: "cascade" }),
    groupId: text("group_id").references(() => componentGroups.id, {
      onDelete: "cascade",
    }),
    position: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.pageId, table.componentId] }),
    index("page_components_component_id").on(table.componentId),
  ]
);

/** A page's logo, favicon or cover image: its bytes and the SHA-256 its URL carries. */
export const pageImages = pgTable(
  "page_images",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => statusPages.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    contentType: text("content_type").notNull(),
    body: bytea().notNull(),
    hash: text().notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.pageId, table.kind] })]
);

/** A human-written record of a problem (CONTEXT.md "Incident"); `resolved_at` is when it ended, null while it is open. */
export const incidents = pgTable("incidents", {
  id: text().primaryKey(),
  title: text().notNull(),
  impact: text().notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  resolvedAt: bigint("resolved_at", { mode: "number" }),
  beganAt: bigint("began_at", { mode: "number" }),
});

/** One timestamped message on an incident with the stage it moves to (CONTEXT.md "Incident update"); its author is the operator's email when written. */
export const incidentUpdates = pgTable(
  "incident_updates",
  {
    id: text().primaryKey(),
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id, { onDelete: "cascade" }),
    stage: text().notNull(),
    message: text().notNull(),
    author: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [index("incident_updates_incident_id").on(table.incidentId)]
);

/** The status one update set on one affected component. The update that first names a component also keeps the status the page showed for it just before; null on any other update and on rows written before. */
export const incidentStatuses = pgTable(
  "incident_statuses",
  {
    updateId: text("update_id")
      .notNull()
      .references(() => incidentUpdates.id, { onDelete: "cascade" }),
    componentId: text("component_id")
      .notNull()
      .references(() => components.id, { onDelete: "cascade" }),
    status: text().notNull(),
    statusBefore: text("status_before"),
  },
  (table) => [
    primaryKey({ columns: [table.updateId, table.componentId] }),
    index("incident_statuses_component_id").on(table.componentId),
  ]
);

/** A maintenance window that repeats (CONTEXT.md "Maintenance series"): its recurrence as JSON text, the starts of the scheduled occurrences cancelled on their own as a JSON array, and the time before which every occurrence was scheduled. */
export const maintenanceSeries = pgTable("maintenance_series", {
  id: text().primaryKey(),
  title: text().notNull(),
  message: text().notNull(),
  recurrence: text().notNull(),
  skippedStarts: text("skipped_starts").notNull().default("[]"),
  scheduledUntil: bigint("scheduled_until", { mode: "number" }).notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/** A component a maintenance series affects, and so each occurrence it schedules. */
export const maintenanceSeriesComponents = pgTable(
  "maintenance_series_components",
  {
    seriesId: text("series_id")
      .notNull()
      .references(() => maintenanceSeries.id, { onDelete: "cascade" }),
    componentId: text("component_id")
      .notNull()
      .references(() => components.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.seriesId, table.componentId] }),
    index("maintenance_series_components_component_id").on(table.componentId),
  ]
);

/** A scheduled period during which its components show under maintenance (CONTEXT.md "Maintenance window"); only the scheduler moves `stage`. An occurrence names its series. */
export const maintenanceWindows = pgTable(
  "maintenance_windows",
  {
    id: text().primaryKey(),
    title: text().notNull(),
    message: text().notNull(),
    startsAt: bigint("starts_at", { mode: "number" }).notNull(),
    endsAt: bigint("ends_at", { mode: "number" }).notNull(),
    stage: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    seriesId: text("series_id").references(() => maintenanceSeries.id, {
      onDelete: "set null",
    }),
    /** The start its series gave an occurrence, kept when the operator moves it: the series knows it by this. */
    seriesStartsAt: bigint("series_starts_at", { mode: "number" }),
  },
  (table) => [index("maintenance_windows_series_id").on(table.seriesId)]
);

/** A component a maintenance window affects. */
export const maintenanceComponents = pgTable(
  "maintenance_components",
  {
    windowId: text("window_id")
      .notNull()
      .references(() => maintenanceWindows.id, { onDelete: "cascade" }),
    componentId: text("component_id")
      .notNull()
      .references(() => components.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.windowId, table.componentId] }),
    index("maintenance_components_component_id").on(table.componentId),
  ]
);

/** The monitors a maintenance window covered, and when (CONTEXT.md "Cover"): spans as JSON text. It outlives its window, so it references none. */
export const maintenanceCovers = pgTable("maintenance_covers", {
  windowId: text("window_id").primaryKey(),
  endsAt: bigint("ends_at", { mode: "number" }).notNull(),
  spans: text().notNull(),
});

/** One subscriber tied to one status page through one channel (CONTEXT.md "Subscription"): the email address, or for a webhook the SHA-256 of its URL with the URL sealed by the install key; the locale of the address it signed up from; and the token in its links, in clear, since every message repeats it. */
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: text().primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPages.id, { onDelete: "cascade" }),
    channel: text().notNull(),
    address: text().notNull(),
    credentials: text(),
    locale: text().notNull(),
    token: text().notNull(),
    status: text().notNull(),
    requestedAt: bigint("requested_at", { mode: "number" }).notNull(),
    confirmedAt: bigint("confirmed_at", { mode: "number" }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("subscriptions_token").on(table.token),
    uniqueIndex("subscriptions_address").on(
      table.pageId,
      table.channel,
      table.address
    ),
  ]
);
