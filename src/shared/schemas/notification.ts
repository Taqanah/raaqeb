/**
 * A notification (CONTEXT.md "Operator notification"): what
 * the queue holds for one channel, and what its recent sends show. The
 * payload is machine values only, never localized: it is the
 * generic webhook's body as Raaqeb posts it, in the Standard Webhooks
 * envelope `{ type, timestamp, data }`, and every
 * other channel renders its text from it in the channel language. The
 * schema is a public contract: a type or a field is added, never changed.
 */
import { z } from "zod";
import { assertionKinds, checkTypes } from "./monitor.ts";
import {
  type ReasonName,
  type ReasonParams,
  reasonNameSchema,
} from "./reason.ts";

/** An instant as the payload carries it: ISO 8601 in UTC, to the millisecond. */
const instant = z.iso.datetime();

/** The monitor an event is about, as it was when the notification was queued. */
export const notificationMonitorSchema = z.object({
  adminUrl: z
    .url()
    .optional()
    .describe(
      "The monitor's page in the admin area, at the public address; absent when the install stores none."
    ),
  checkType: z.enum(checkTypes).describe("The monitor's check type."),
  description: z
    .string()
    .optional()
    .describe("The monitor's description; absent when it has none."),
  id: z.string().describe("The monitor's id."),
  name: z.string().describe("The monitor's name."),
  target: z
    .string()
    .nullable()
    .describe(
      "The URL, `host:port` or name the check reaches; null for a heartbeat or external alert monitor."
    ),
});

const event = <Type extends string, Data extends z.ZodRawShape>(
  type: Type,
  data: Data
) =>
  z.object({
    data: z
      .object({
        monitor: notificationMonitorSchema.describe(
          "The monitor the event is about, as it was when the notification was queued."
        ),
        ...data,
      })
      .describe("What the event is about."),
    timestamp: instant.describe(
      "When the event happened: the start of the check that raised it, in UTC."
    ),
    type: z.literal(type).describe("The notification's type."),
  });

/** A monitor whose stored settings cannot be read, or can be again: its check type may be the part that cannot. */
const settingsEvent = <Type extends string>(type: Type, when: string) =>
  z.object({
    data: z
      .object({
        monitor: notificationMonitorSchema
          .omit({ checkType: true })
          .describe("The monitor."),
      })
      .describe("What the event is about."),
    timestamp: instant.describe(when),
    type: z.literal(type).describe("The notification's type."),
  });

/** A probe going silent or reporting again (CONTEXT.md "Probe"): sent to the channels of the monitors it checks. */
function probeEvent<Type extends string>(type: Type, when: string) {
  return z.object({
    data: z
      .object({
        lastHeardAt: instant.describe(
          "When the install last heard from the probe, in UTC."
        ),
        outdated: z
          .literal(true)
          .optional()
          .describe(
            "There when the event is about the probe's build, not its silence: it still calls, and is too old to be given the monitors whose assertions match a pattern."
          ),
        probe: z
          .object({
            id: z.string().describe("The probe's id."),
            name: z.string().describe("The probe's name."),
          })
          .describe("The probe."),
      })
      .describe("What the event is about."),
    timestamp: instant.describe(when),
    type: z.literal(type).describe("The notification's type."),
  });
}

/** Another channel, as the notifications about it name it. */
const aboutChannel = z
  .object({
    id: z.string().describe("The channel's id."),
    name: z.string().describe("The channel's name."),
  })
  .describe("The channel the event is about, which is not this one.");

/** The checks no longer being recorded, or recorded again: sent to the channels of every unpaused monitor. */
function recordingEvent<Type extends string>(type: Type, when: string) {
  return z.object({
    data: z
      .object({
        lastRecordedAt: instant
          .nullable()
          .describe(
            "When the last check was recorded before they stopped being recorded, in UTC; null when none ever was."
          ),
      })
      .describe("What the event is about."),
    timestamp: instant.describe(when),
    type: z.literal(type).describe("The notification's type."),
  });
}

const timeMs = z.int().min(0).optional();

/** What the check behind an outage expected and saw, where its reason carries values. */
const seen = {
  assertion: z
    .object({
      kind: z
        .enum(assertionKinds)
        .describe(
          "The kind, which says whether `expected` is asked for or, for `body_not_contains`, forbidden."
        ),
      name: z.string().optional().describe("The header it reads."),
      path: z.string().optional().describe("The JSON path it reads."),
    })
    .optional()
    .describe("The assertion that failed; absent for any other reason."),
  expected: z
    .string()
    .optional()
    .describe(
      "What the check expected, as text of up to 200 characters; absent when its reason has no expected value."
    ),
  observed: z
    .string()
    .optional()
    .describe(
      "What the check saw instead, as text of up to 200 characters, with every credential of the monitor masked; absent when its reason saw no value."
    ),
  limitMs: timeMs.describe(
    "The response time a slow check had to stay under, or the longest a heartbeat monitor's job may run, in milliseconds; absent for any other reason."
  ),
  observedMs: timeMs.describe(
    "The response time a slow check took, or how long the job ran, in milliseconds; absent for any other reason and while the job still runs."
  ),
};

/** Every notification a channel can receive, by its type. */
export const notificationPayloadSchema = z.discriminatedUnion("type", [
  event("monitor.down", {
    incidentUrl: z
      .url()
      .optional()
      .describe(
        "The admin area's new-incident page for this monitor; absent when the install stores no public address."
      ),
    locations: z
      .array(
        z.object({
          id: z
            .string()
            .describe("`main` for the install itself, else the probe's id."),
          name: z
            .string()
            .nullable()
            .describe("The probe's name; null for the install itself."),
        })
      )
      .optional()
      .describe(
        "The locations whose checks saw the monitor down, for a monitor checked from more than one; absent otherwise."
      ),
    reason: reasonNameSchema.describe("Why the check failed."),
    ...seen,
    failure: z
      .object({
        exitCode: z
          .int()
          .min(0)
          .max(255)
          .optional()
          .describe("The exit code the job gave, when it gave one."),
        message: z
          .string()
          .max(256)
          .optional()
          .describe(
            "The short message the job sent, or the words of the alert an alerting tool opened on an external alert monitor, on one line and cut to 256 characters, when there are any."
          ),
      })
      .optional()
      .describe(
        "What a job that reported its own failure carried, or the alert that took an external alert monitor down; absent for any other reason."
      ),
  }),
  event("monitor.recovered", {
    down: z
      .object({
        reason: reasonNameSchema.describe("Why the outage opened."),
        ...seen,
      })
      .optional()
      .describe(
        "What the outage's down notification said, when this channel had not taken it before the monitor recovered: this notification then speaks for both, and no `monitor.down` follows. Absent otherwise."
      ),
    downtimeMs: z
      .int()
      .min(0)
      .describe(
        "How long the outage lasted, in milliseconds. With a success threshold above 1, from the first outage the down notification spoke for to the end of the last."
      ),
  }),
  event("monitor.degraded_started", {
    reason: reasonNameSchema.describe("Why the check is degraded."),
    limitMs: timeMs.describe(
      "The monitor's degraded threshold, in milliseconds."
    ),
    observedMs: timeMs.describe(
      "The response time the check saw, in milliseconds."
    ),
  }),
  event("monitor.degraded_ended", {}),
  event("monitor.reminder", {
    downForMs: z
      .int()
      .min(0)
      .describe(
        "How long ago the monitor went down, in milliseconds. With a success threshold above 1, since the first outage the down notification spoke for."
      ),
    reason: reasonNameSchema.describe("The reason the outage opened with."),
    ...seen,
  }),
  event("monitor.certificate_expiring", {
    certificate: z
      .object({
        daysLeft: z
          .int()
          .describe(
            "Whole days left, rounded down: 1 with 35 hours left, 0 under a day. `notAfter` holds the instant."
          ),
        intermediate: z
          .string()
          .optional()
          .describe(
            "The name of the intermediate certificate that expires, which the monitor's server sends beside its own. Left out when it is the server's own certificate."
          ),
        notAfter: instant.describe("When the certificate expires, in UTC."),
      })
      .describe("The certificate that expires."),
  }),
  event("monitor.domain_expiring", {
    domain: z
      .object({
        daysLeft: z.int().describe("Whole days left, rounded down."),
        expiresAt: instant.describe(
          "When the domain's registration expires, in UTC."
        ),
        name: z
          .string()
          .describe("The registered domain, as its registry names it."),
      })
      .describe("The registration of the domain the monitor's host is in."),
  }),
  settingsEvent(
    "monitor.unreadable",
    "When the install found that it cannot read the monitor's stored settings, in UTC."
  ),
  settingsEvent(
    "monitor.readable",
    "When the install could read the monitor's stored settings again, in UTC."
  ),
  probeEvent(
    "probe.silent",
    "When the install stopped hearing from the probe, two minutes after its last contact, or found it outdated; in UTC."
  ),
  probeEvent(
    "probe.reporting",
    "When the probe was heard again after it went silent, or was given every monitor again after it was outdated; in UTC."
  ),
  recordingEvent(
    "checks.failing",
    "When no due check could be recorded for two minutes, in UTC."
  ),
  recordingEvent(
    "checks.recovered",
    "When a check was recorded again, in UTC."
  ),
  // The install's own network is back (ADR-0012).
  z.object({
    data: z
      .object({
        from: instant.describe(
          "When the first check not judged began, in UTC."
        ),
        monitorsNotJudged: z
          .int()
          .min(0)
          .describe("How many monitors had a check that was not judged."),
        to: instant.describe("When the network was found to be back, in UTC."),
      })
      .describe("What the event is about."),
    timestamp: instant.describe("When the notification was sent, in UTC."),
    type: z.literal("network.recovered").describe("The notification's type."),
  }),
  z.object({
    data: z
      .object({
        channel: aboutChannel,
        error: z
          .string()
          .optional()
          .describe(
            "What its receiver answered or the connection failed with, with every secret of the channel taken out; absent when neither said anything."
          ),
        lost: z
          .object({
            name: z
              .string()
              .nullable()
              .describe(
                "The name of the monitor, probe or channel it was about; null for one about Raaqeb itself."
              ),
            reason: reasonNameSchema
              .optional()
              .describe(
                "Why its monitor was down or degraded; absent for any other notification."
              ),
            type: z.string().describe("Its notification type."),
          })
          .describe("The first notification the channel lost."),
        observed: z
          .string()
          .optional()
          .describe(
            "The status its receiver answered with; absent when it did not answer."
          ),
        reason: reasonNameSchema.describe("Why its last attempt failed."),
      })
      .describe("What the event is about."),
    timestamp: instant.describe(
      "When the channel had refused everything for twelve and a half minutes, in UTC."
    ),
    type: z.literal("channel.failing").describe("The notification's type."),
  }),
  z.object({
    data: z
      .object({ channel: aboutChannel })
      .describe("What the event is about."),
    timestamp: instant.describe(
      "When the channel had taken everything for as long, or a test sent to it went through, in UTC."
    ),
    type: z.literal("channel.recovered").describe("The notification's type."),
  }),
  z.object({
    data: z
      .object({
        channel: z
          .object({
            id: z.string().describe("The channel's id."),
            name: z.string().describe("The channel's name."),
          })
          .describe("The channel being tested."),
      })
      .describe("What the test is about."),
    timestamp: instant.describe(
      "When the operator asked for the test, in UTC."
    ),
    type: z.literal("channel.test").describe("The notification's type."),
  }),
]);

/** What a webhook channel posts, by type: the stored payload and its one line of text. */
export const webhookBodySchemas = notificationPayloadSchema.options.map(
  (option) =>
    option.extend({
      text: z
        .string()
        .describe(
          "What happened in English, such as `Main website is down: status 503`, then on its own line the link to the monitor's page when the install stores a public address."
        ),
    })
);
export type NotificationPayload = z.infer<typeof notificationPayloadSchema>;
export type NotificationType = NotificationPayload["type"];

/** Who a notification is for: a monitor event for the operator, a channel's "send test", or a subscriber. */
export const notificationKinds = ["operator", "test", "subscriber"] as const;
export type NotificationKind = (typeof notificationKinds)[number];

/** The kinds a channel sends; a subscriber's notification goes to its subscription (shared/schemas/subscription.ts). */
export type ChannelNotificationKind = Exclude<NotificationKind, "subscriber">;

/** Waiting for its next attempt, delivered, or given up after the last retry. */
export const notificationStatuses = ["pending", "sent", "failed"] as const;
export type NotificationStatus = (typeof notificationStatuses)[number];

/** Why an attempt failed: a code from the reason dictionary with what it saw, and the driver's text with every secret taken out. */
export interface SendFailure {
  readonly error: string | undefined;
  readonly params: ReasonParams;
  readonly reason: ReasonName;
}

/** One notification for a channel as the queue holds it and the recent sends show it. */
export interface Notification {
  readonly attempts: number;
  readonly channelId: string;
  /** When its receiver first refused it while it waits, or the message it took the place of. */
  readonly failingSince?: number | undefined;
  /** The failure of the last attempt; a pending notification shows why it waits. */
  readonly failure: SendFailure | undefined;
  readonly finishedAt: number | undefined;
  readonly id: string;
  readonly kind: ChannelNotificationKind;
  /** When a pending notification is tried next; nothing once it is finished. */
  readonly nextAttemptAt: number | undefined;
  readonly payload: NotificationPayload;
  readonly queuedAt: number;
  readonly status: NotificationStatus;
}
