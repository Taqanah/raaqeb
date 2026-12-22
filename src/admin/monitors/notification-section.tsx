/**
 * The monitor form's notifications: the notification channels the monitor selects, the monitor events
 * that notify them, and the reminder while it stays down. A new monitor
 * starts with the channels that apply to new monitors and all six events
 * (draft.ts `draftOf`). An event that cannot happen for the monitor as the
 * form stands is greyed with the reason, or hidden where the check type
 * never raises it. With no channel yet, the section links to the
 * new-channel page.
 */
import { Link } from "@tanstack/react-router";
import { type ReactNode, useCallback } from "react";
import { AdvancedGroup } from "@/admin/shell/advanced.tsx";
import {
  formatUnit,
  joinNames,
  normalizeDigits,
} from "@/shared/i18n/format.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { ChannelChoice } from "@/shared/schemas/channel.ts";
import {
  isCalled,
  type MonitorEventKind,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import { domainExpiryWarningDays } from "@/shared/schemas/registration.ts";
import { Badge } from "@/shared/ui/badge.tsx";
import { buttonVariants } from "@/shared/ui/button.tsx";
import { Checkbox } from "@/shared/ui/checkbox.tsx";
import { cn } from "@/shared/ui/cn.ts";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/shared/ui/field.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/shared/ui/native-select.tsx";
import { Switch } from "@/shared/ui/switch.tsx";
import {
  type FieldErrors,
  isHttps,
  type MonitorDraft,
  registrationHostOf,
  reminderChoicesMs,
} from "./draft.ts";
import {
  type FieldChange,
  type FlagChange,
  FlagField,
  intervalLabel,
  TextField,
} from "./form-parts.tsx";

/** Each monitor event's label, which the recent sends reuse. */
export const eventLabels: Readonly<Record<MonitorEventKind, MessageId>> = {
  certificate_expiring: "monitor_event_certificate_expiring",
  domain_expiring: "monitor_event_domain_expiring",
  degraded_ended: "monitor_event_degraded_ended",
  degraded_started: "monitor_event_degraded_started",
  down: "monitor_event_down",
  recovered: "monitor_event_recovered",
};

/** The channels the monitor notifies, or with none yet the way to add one. */
export function ChannelChoices({
  channels,
  draft,
  onChannel,
}: {
  readonly channels: readonly ChannelChoice[];
  readonly draft: MonitorDraft;
  readonly onChannel: (id: string, on: boolean) => void;
}): ReactNode {
  const { t } = useMessages();
  const sent = sentEvents(draft);
  return (
    // The checklist and a silent monitor's page link here.
    <FieldGroup className="gap-3" id="section-notifications">
      <FieldLabel>{t("monitor_section_channels")}</FieldLabel>
      {channels.length === 0 ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-muted-foreground">
            {t("monitor_channels_empty")}
          </span>
          <Link
            className={buttonVariants({ size: "sm", variant: "outline" })}
            to="/admin/channels/new"
          >
            {t("channel_add")}
          </Link>
        </div>
      ) : (
        <div className="flex flex-col gap-3" data-slot="monitor-channels">
          {channels.map((channel) => (
            <ChannelChoiceRow
              channel={channel}
              checked={draft.channels.includes(channel.id)}
              key={channel.id}
              onChannel={onChannel}
              sent={sent}
            />
          ))}
        </div>
      )}
    </FieldGroup>
  );
}

/** What notifies the channels: the events, and the reminder while it stays down. */
export function NotificationsSection({
  draft,
  errors,
  onEvent,
  onField,
  onFlag,
}: {
  readonly draft: MonitorDraft;
  readonly errors: FieldErrors;
  readonly onEvent: (kind: MonitorEventKind, on: boolean) => void;
  readonly onField: FieldChange;
  readonly onFlag: FlagChange;
}): ReactNode {
  const { t } = useMessages();
  return (
    <AdvancedGroup title={t("monitor_section_notifications")}>
      <EventChoices draft={draft} onEvent={onEvent} />
      {isCalled(draft.type) ? null : (
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            errors={errors}
            hint={t("monitor_field_failure_threshold_hint")}
            inputMode="numeric"
            label={t("monitor_field_failure_threshold")}
            name="failureThreshold"
            onField={onField}
            path="failureThreshold"
            value={draft.failureThreshold}
          />
          <TextField
            errors={errors}
            inputMode="numeric"
            label={t("monitor_field_success_threshold")}
            name="successThreshold"
            onField={onField}
            path="successThreshold"
            value={draft.successThreshold}
          />
        </div>
      )}
      <ReminderChoice draft={draft} onField={onField} onFlag={onFlag} />
    </AdvancedGroup>
  );
}

/** The events the form offers: the degraded pair is hidden for a heartbeat monitor, which is never degraded, certificate expiring shows only once the form reads a certificate, and domain expiring only once it reads a registration. */
function shownEvents(draft: MonitorDraft): readonly MonitorEventKind[] {
  const withCertificate =
    draft.type === "tls" ||
    (draft.type === "http" && draft.tlsExpiry && isHttps(draft.url));
  const withRegistration =
    draft.domainExpiry && registrationHostOf(draft) !== undefined;
  return monitorEventKinds.filter((kind) => {
    if (kind === "certificate_expiring") {
      return withCertificate;
    }
    if (kind === "domain_expiring") {
      return withRegistration;
    }
    return !(isDegraded(kind) && isCalled(draft.type));
  });
}

const isDegraded = (kind: MonitorEventKind): boolean =>
  kind === "degraded_started" || kind === "degraded_ended";

/** Whether the event waits for a threshold, as the form stands, saved or not: without one the degraded pair cannot happen (shared/domain/events.ts). */
const needsThreshold = (draft: MonitorDraft, kind: MonitorEventKind): boolean =>
  isDegraded(kind) && draft.degradedMs.trim() === "";

/** The events the monitor sends as the form stands: switched on, and able to happen. */
const sentEvents = (draft: MonitorDraft): readonly MonitorEventKind[] =>
  shownEvents(draft).filter(
    (kind) => draft.events.includes(kind) && !needsThreshold(draft, kind)
  );

/** The monitor's events as switches. */
function EventChoices({
  draft,
  onEvent,
}: {
  readonly draft: MonitorDraft;
  readonly onEvent: (kind: MonitorEventKind, on: boolean) => void;
}): ReactNode {
  const { locale, t } = useMessages();
  const sent = sentEvents(draft);
  const days = Number(normalizeDigits(draft.tlsExpiryDays).trim());
  const certificateHint =
    Number.isInteger(days) && days > 0
      ? t("monitor_event_certificate_hint", {
          days: formatUnit(locale, days, "day", "long"),
        })
      : undefined;
  return (
    <FieldGroup className="gap-3" data-slot="monitor-events">
      <FieldLabel>{t("monitor_field_events")}</FieldLabel>
      {shownEvents(draft).map((kind) => {
        const disabled = needsThreshold(draft, kind);
        let hint: string | undefined;
        if (disabled) {
          hint = t("monitor_event_degraded_hint");
        } else if (kind === "certificate_expiring") {
          hint = certificateHint;
        } else if (kind === "domain_expiring") {
          hint = t("monitor_event_domain_hint", {
            days: formatUnit(locale, domainExpiryWarningDays, "day", "long"),
          });
        }
        return (
          <EventSwitch
            // An event that cannot happen shows off; the stored choice is kept for when it can.
            checked={sent.includes(kind)}
            disabled={disabled}
            hint={hint}
            key={kind}
            kind={kind}
            label={t(eventLabels[kind])}
            onEvent={onEvent}
          />
        );
      })}
    </FieldGroup>
  );
}

/** One monitor event as a switch, on the monitor form and on a channel's. */
export function EventSwitch({
  checked,
  disabled = false,
  hint,
  kind,
  label,
  onEvent,
}: {
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly hint?: string | undefined;
  readonly kind: MonitorEventKind;
  readonly label: string;
  readonly onEvent: (kind: MonitorEventKind, on: boolean) => void;
}): ReactNode {
  const change = useCallback(
    (on: boolean) => onEvent(kind, on),
    [kind, onEvent]
  );
  const id = `event-${kind}`;
  return (
    <Field orientation="horizontal">
      <Switch
        checked={checked}
        data-event={kind}
        disabled={disabled}
        id={id}
        onCheckedChange={change}
      />
      <div className="flex flex-col gap-0.5">
        <FieldLabel className={cn(disabled && "opacity-50")} htmlFor={id}>
          {label}
        </FieldLabel>
        {hint ? <FieldDescription>{hint}</FieldDescription> : null}
      </div>
    </Field>
  );
}

/** The reminder while down: a switch, and its interval once on. It repeats the down notification, so it waits for the down event. */
function ReminderChoice({
  draft,
  onField,
  onFlag,
}: {
  readonly draft: MonitorDraft;
  readonly onField: FieldChange;
  readonly onFlag: FlagChange;
}): ReactNode {
  const { locale, t } = useMessages();
  const withDown = draft.events.includes("down");
  // A stored interval the list does not offer stays offered, so an edit never changes it silently.
  const choices = reminderChoicesMs.includes(draft.reminderMs)
    ? reminderChoicesMs
    : [...reminderChoicesMs, draft.reminderMs].sort((a, b) => a - b);
  return (
    <FieldGroup className="gap-3">
      <FlagField
        checked={draft.reminder && withDown}
        disabled={!withDown}
        hint={t(
          withDown
            ? "monitor_field_reminder_hint"
            : "monitor_reminder_needs_down"
        )}
        label={t("monitor_field_reminder")}
        name="reminder"
        onFlag={onFlag}
        slot="monitor-reminder"
      />
      {draft.reminder && withDown ? (
        <Field className="max-w-xs">
          <FieldLabel htmlFor="reminderMs">
            {t("monitor_field_reminder_every")}
          </FieldLabel>
          <NativeSelect
            className="w-full"
            id="reminderMs"
            name="reminderMs"
            onChange={onField}
            value={String(draft.reminderMs)}
          >
            {choices.map((ms) => (
              <NativeSelectOption key={ms} value={String(ms)}>
                {intervalLabel(locale, ms)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      ) : null}
    </FieldGroup>
  );
}

function ChannelChoiceRow({
  channel,
  checked,
  onChannel,
  sent,
}: {
  readonly channel: ChannelChoice;
  readonly checked: boolean;
  readonly onChannel: (id: string, on: boolean) => void;
  /** The events the monitor sends, of which the row names those the channel does not take. */
  readonly sent: readonly MonitorEventKind[];
}): ReactNode {
  const { locale, t } = useMessages();
  const notTaken = sent.filter((kind) => !channel.events.includes(kind));
  const change = useCallback(
    (on: boolean) => onChannel(channel.id, on),
    [channel.id, onChannel]
  );
  const id = `channel-${channel.id}`;
  return (
    <Field orientation="horizontal">
      <Checkbox
        checked={checked}
        data-channel={channel.id}
        id={id}
        onCheckedChange={change}
      />
      <div className="flex flex-col gap-0.5">
        <FieldLabel className="flex items-center gap-2" htmlFor={id}>
          <bdi>{channel.name}</bdi>
          <Badge variant="outline">{t(`channel_type_${channel.type}`)}</Badge>
        </FieldLabel>
        {checked && notTaken.length > 0 ? (
          <FieldDescription data-slot="events-not-taken">
            {t("monitor_channel_not_taken", {
              events: joinNames(
                locale,
                notTaken.map((kind) => t(eventLabels[kind]))
              ),
            })}
          </FieldDescription>
        ) : null}
      </div>
    </Field>
  );
}
