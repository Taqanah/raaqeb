/** Who the open outage's notification reached, or why it went to no one, in one line of the problem. */
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { SendStatus } from "@/admin/channels/send-parts.tsx";
import {
  formatDateTimeWithZone,
  formatWhen,
  type TimeOptions,
} from "@/shared/i18n/format.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { OutageSend, Telling } from "@/shared/schemas/detail.ts";
import type { NotificationStatus } from "@/shared/schemas/notification.ts";

const link = "font-medium text-foreground underline-offset-4 hover:underline";

const words: Readonly<
  Record<
    Exclude<
      Telling["kind"],
      "counting" | "counting_slow" | "parent" | "sends" | "window"
    >,
    MessageId
  >
> = {
  due: "channel_send_queued",
  event_off: "monitor_telling_event_off",
  no_record: "monitor_telling_no_record",
  not_kept: "monitor_telling_not_kept",
};

export function TellingLine({
  clock,
  now,
  telling,
}: {
  readonly clock: TimeOptions;
  readonly now: number;
  readonly telling: Telling;
}): ReactNode {
  const { locale, t } = useMessages();
  if (telling.kind === "sends") {
    return (
      <ul
        className="flex flex-wrap gap-x-6 gap-y-1"
        data-slot="telling"
        data-telling="sends"
      >
        {telling.sends.map((send) => (
          <Send clock={clock} key={send.channelId} now={now} send={send} />
        ))}
      </ul>
    );
  }
  let line: ReactNode;
  switch (telling.kind) {
    case "window":
      line = t("monitor_telling_window", {
        when: formatDateTimeWithZone(locale, telling.until, clock),
      });
      break;
    case "counting":
      line = t("monitor_telling_counting", {
        needed: telling.needed,
        seen: telling.seen,
      });
      break;
    case "counting_slow":
      line = t("monitor_telling_counting_slow", {
        needed: telling.needed,
        seen: telling.seen,
      });
      break;
    case "parent":
      line = (
        <>
          {t("monitor_telling_parent")}{" "}
          <Link
            className={link}
            params={{ id: telling.id }}
            to="/admin/monitors/$id"
          >
            <bdi>{telling.name}</bdi>
          </Link>
        </>
      );
      break;
    default:
      line = t(words[telling.kind]);
  }
  return (
    <p
      className="text-muted-foreground"
      data-slot="telling"
      data-telling={telling.kind}
    >
      {line}
    </p>
  );
}

/** One channel: its name, which opens the page that says why a send failed, how the send went and when, or when it is tried next. */
function Send({
  clock,
  now,
  send,
}: {
  readonly clock: TimeOptions;
  readonly now: number;
  readonly send: OutageSend;
}): ReactNode {
  const { t } = useMessages();
  return (
    <li className="flex items-center gap-2" data-channel={send.channelId}>
      <Link
        className={link}
        params={{ id: send.channelId }}
        to="/admin/channels/$id"
      >
        <bdi>{send.name}</bdi>
      </Link>
      {send.status === "not_kept" ? (
        <span className="text-muted-foreground">
          {t("monitor_telling_send_not_kept")}
        </span>
      ) : (
        <>
          <SendStatus send={send} />
          <SendTime at={send.at} clock={clock} now={now} status={send.status} />
        </>
      )}
    </li>
  );
}

/** When a send finished, or when a failed one is tried next; nothing for a try that is overdue, since it goes when its turn comes. */
function SendTime({
  at,
  clock,
  now,
  status,
}: {
  readonly at: number | undefined;
  readonly clock: TimeOptions;
  readonly now: number;
  readonly status: NotificationStatus;
}): ReactNode {
  const { locale } = useMessages();
  if (at === undefined || (status === "pending" && at <= now)) {
    return null;
  }
  return (
    <time
      className="text-muted-foreground"
      dateTime={new Date(at).toISOString()}
      title={formatDateTimeWithZone(locale, at, clock)}
    >
      {formatWhen(locale, at, { ...clock, now })}
    </time>
  );
}
