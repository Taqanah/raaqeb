/**
 * How a notification's outcome reads on the channel screens: its status as a badge in the status colours, and a failure as its
 * reason worded in the reader's locale with the driver's text as a token.
 */
import type { ReactNode } from "react";
import { FailureDetail } from "@/admin/monitors/check-parts.tsx";
import { eventLabels } from "@/admin/monitors/notification-section.tsx";
import {
  formatDateTimeWithZone,
  type TimeOptions,
} from "@/shared/i18n/format.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { ChannelType } from "@/shared/schemas/channel.ts";
import type {
  Notification,
  NotificationStatus,
  NotificationType,
  SendFailure,
} from "@/shared/schemas/notification.ts";
import { reasonMessageId } from "@/shared/schemas/reason.ts";
import { Badge } from "@/shared/ui/badge.tsx";

/** A monitor event's notification by the monitor form's label for its event; a reminder by the form's reminder switch. */
const eventTypeLabels: Readonly<
  Record<Exclude<NotificationType, "channel.test">, MessageId>
> = {
  "monitor.certificate_expiring": eventLabels.certificate_expiring,
  "monitor.domain_expiring": eventLabels.domain_expiring,
  "monitor.degraded_ended": eventLabels.degraded_ended,
  "monitor.degraded_started": eventLabels.degraded_started,
  "monitor.down": eventLabels.down,
  "monitor.recovered": eventLabels.recovered,
  "monitor.reminder": "monitor_field_reminder",
  "channel.failing": "channel_event_channel_failing",
  "channel.recovered": "channel_event_channel_recovered",
  "monitor.readable": "channel_event_readable",
  "monitor.unreadable": "channel_event_unreadable",
  "checks.failing": "channel_event_checks_failing",
  "checks.recovered": "channel_event_checks_recovered",
  "network.recovered": "channel_event_network_recovered",
  "probe.reporting": "channel_event_probe_reporting",
  "probe.silent": "channel_event_probe_silent",
};

/** What a send shows: its stored status, except a pending one no attempt has failed yet, which is queued. */
type SendState = NotificationStatus | "queued";

const stateWords: Readonly<Record<SendState, MessageId>> = {
  failed: "channel_send_failed",
  pending: "channel_send_pending",
  queued: "channel_send_queued",
  sent: "channel_send_sent",
};

const stateVariants = {
  failed: "down",
  pending: "degraded",
  queued: "secondary",
  sent: "up",
} as const;

/** A send's status, and the failure of its last attempt: a pending one without a failure has not been tried yet. */
export function SendStatus({
  send,
  slot,
}: {
  readonly send: {
    readonly failure: SendFailure | undefined;
    readonly status: NotificationStatus;
  };
  readonly slot?: string;
}): ReactNode {
  const { t } = useMessages();
  const state: SendState =
    send.status === "pending" && send.failure === undefined
      ? "queued"
      : send.status;
  return (
    <Badge
      data-slot={slot}
      data-status={send.status}
      variant={stateVariants[state]}
    >
      {t(stateWords[state])}
    </Badge>
  );
}

/** A failed attempt: the reason in words, then what it saw and the driver's text, as the monitor screens show a failure. */
export function SendFailureText({
  channelType,
  failure,
}: {
  /** The channel's type, for a refusal only its platform can explain. */
  readonly channelType?: ChannelType;
  readonly failure: SendFailure;
}): ReactNode {
  const { t } = useMessages();
  // The Bot API answers 401 to a token it does not know and 404 to one that is no token at all.
  const tokenRefused =
    channelType === "telegram" &&
    failure.params.reason === "unexpected_status" &&
    (failure.params.observed === 401 || failure.params.observed === 404);
  return (
    <div className="flex flex-col gap-2 text-sm" data-reason={failure.reason}>
      <span>{t(reasonMessageId(failure.reason))}</span>
      {tokenRefused ? (
        <span data-slot="telegram-token-refused">
          {t("channel_telegram_token_refused")}
        </span>
      ) : null}
      <FailureDetail failure={failure} />
    </div>
  );
}

/** One row of the recent sends: what was sent, how it went and when. */
export function SendRow({
  channelType,
  clock,
  send,
}: {
  readonly channelType?: ChannelType;
  readonly clock: TimeOptions;
  readonly send: Notification;
}): ReactNode {
  const { locale, t } = useMessages();
  return (
    <li
      className="flex flex-col gap-2 border-border border-b py-3 last:border-b-0"
      data-send={send.id}
      data-status={send.status}
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <SendStatus send={send} />
        {send.payload.type === "channel.test" ? (
          <Badge variant="secondary">{t("channel_send_test_kind")}</Badge>
        ) : (
          <span>{t(eventTypeLabels[send.payload.type])}</span>
        )}
        <span className="text-muted-foreground">
          {formatDateTimeWithZone(
            locale,
            // Not when it was queued: a down notification to go again is queued ahead of now.
            send.finishedAt ?? Date.parse(send.payload.timestamp),
            clock
          )}
        </span>
        <span className="text-muted-foreground">
          {t("channel_send_attempts", { count: send.attempts })}
        </span>
      </div>
      {send.failure ? (
        <SendFailureText channelType={channelType} failure={send.failure} />
      ) : null}
      {send.nextAttemptAt === undefined ? null : (
        <p className="text-muted-foreground text-xs">
          {t("channel_send_next", {
            when: formatDateTimeWithZone(locale, send.nextAttemptAt, clock),
          })}
        </p>
      )}
    </li>
  );
}
