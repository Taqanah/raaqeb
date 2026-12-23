/**
 * A notification as text in the channel language. The links come apart, since a chat shows the
 * words that open one and plain text writes its address.
 */

import { loadCatalog } from "@/server/settings/language.ts";
import { assertionLabels, assertionRule } from "@/shared/domain/assertions.ts";
import {
  formatDateTimeWithZone,
  formatDuration,
  formatRunTime,
  formatTimeLeft,
  formatUnit,
  joinNames,
} from "@/shared/i18n/format.ts";
import { directionOf, type Locale } from "@/shared/i18n/locale.ts";
import { createMessages, type MessageId } from "@/shared/i18n/messages.ts";
import type { NotificationLink } from "@/shared/schemas/channel.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import {
  limitOf,
  type ReasonName,
  reasonMessageId,
} from "@/shared/schemas/reason.ts";
import type { ChannelPayload } from "./channel.ts";

/** A URL the text opens: the words a channel that can link shows for it, and the label-value line plain text writes. */
export interface TextLink extends NotificationLink {
  readonly line: string;
}

export interface NotificationText {
  /** The one of the lines that carries the monitor's description, for a channel that shows it as prose. */
  readonly description?: string | undefined;
  /** The label-value lines. */
  readonly lines: readonly string[];
  /** After the lines: the monitor's page, then the open-incident link. */
  readonly links: readonly TextLink[];
  /** Said before the lines, where the subject leaves something to explain: a test, a probe and a monitor that cannot be read. */
  readonly sentence?: string;
  /** What happened, as a title or a message's first line. */
  readonly subject: string;
}

type Payload = ChannelPayload["notification"];
type Told =
  | Exclude<Payload, { type: "channel.failing" }>["data"]
  | NonNullable<
      Extract<Payload, { type: "monitor.recovered" }>["data"]["down"]
    >;

/** Whether a certificate warning is about an intermediate the server sends, not the monitor's own certificate. */
export function isIntermediate(notification: NotificationPayload): boolean {
  return (
    notification.type === "monitor.certificate_expiring" &&
    notification.data.certificate.intermediate !== undefined
  );
}

const subjects: Readonly<
  Record<Exclude<Payload["type"], "channel.test">, MessageId>
> = {
  "channel.failing": "channel_subject_channel_failing",
  "channel.recovered": "channel_subject_channel_recovered",
  "checks.failing": "channel_subject_checks_failing",
  "checks.recovered": "channel_subject_checks_recovered",
  "monitor.certificate_expiring": "channel_subject_certificate_expiring",
  "monitor.degraded_ended": "channel_subject_degraded_ended",
  "monitor.degraded_started": "channel_subject_degraded_started",
  "monitor.domain_expiring": "channel_subject_domain_expiring",
  "monitor.down": "channel_subject_down",
  "monitor.readable": "channel_subject_readable",
  "monitor.recovered": "channel_subject_recovered",
  "monitor.reminder": "channel_subject_reminder",
  "monitor.unreadable": "channel_subject_unreadable",
  "network.recovered": "channel_subject_network_recovered",
  "probe.reporting": "channel_subject_probe_reporting",
  "probe.silent": "channel_subject_probe_silent",
};

/** The monitor notifications whose subject leaves something to explain, and what a certificate's says when it has expired or is an intermediate. */
function wordsOf(
  notification: Exclude<
    Payload,
    {
      type:
        | `channel.${string}`
        | "checks.failing"
        | "checks.recovered"
        | "probe.reporting"
        | "probe.silent";
    }
  >
): { readonly sentence?: MessageId | undefined; readonly subject: MessageId } {
  if (notification.type !== "monitor.certificate_expiring") {
    return {
      sentence: settingsSentences[notification.type],
      subject: subjectOf(notification),
    };
  }
  const { intermediate, notAfter } = notification.data.certificate;
  const expired = Date.parse(notAfter) <= Date.parse(notification.timestamp);
  if (intermediate === undefined) {
    return {
      subject: expired
        ? "channel_subject_certificate_expired"
        : subjects[notification.type],
    };
  }
  return expired
    ? {
        sentence: "channel_text_intermediate_expired",
        subject: "channel_subject_intermediate_expired",
      }
    : {
        sentence: "channel_text_intermediate_expiring",
        subject: "channel_subject_intermediate_expiring",
      };
}

/** What would break a line in two or turn its direction: a target's answer is quoted in one. */
const lineBreaking = /[\p{Cc}\s\u2028-\u202E\u2066-\u2069]+/gu;
/** The most of an observed value the subject quotes; its line has the whole. */
const subjectValueMax = 60;
/** An English reason's first letter, read after a colon; a name keeps its own. */
const firstLetter = /^(?!Docker)[A-Z](?=[a-z ])/;
const lowered = (words: string): string =>
  words.replace(firstLetter, (letter) => letter.toLowerCase());

/** A symbol where a value starts or ends, which an Arabic line would move to its other side. */
const edgeSymbol = /^[^\p{L}\p{N}]|[^\p{L}\p{N}]$/u;

/** A machine value in a line of plain text, held left to right by the characters Unicode has for it only where its order would break. */
const inOrder = (value: string, locale: Locale): string =>
  directionOf(locale) === "rtl" && edgeSymbol.test(value)
    ? `\u2066${value}\u2069`
    : value;

/** The text without those characters, for a channel that marks direction itself. */
export const withoutIsolates = (text: string): string =>
  text.replaceAll("\u2066", "").replaceAll("\u2069", "");

/** The rules that read a body: what they saw is the page's own markup, so the rule is what says why. */
const bodyRules: ReadonlySet<string> = new Set([
  "body_contains",
  "body_not_contains",
]);

interface Seen {
  readonly expected?: string;
  readonly observed?: string;
  /** What the first line quotes, before its cut, and the rule's words that stand before it. */
  readonly said?: { readonly before: string; readonly value: string };
}

/** What a check expected and saw, in the channel language: an assertion with its kind's words, which may forbid the value, and an empty value by its word. */
function seenBy(
  data: Told,
  locale: Locale,
  word: (id: MessageId, values?: Record<string, string>) => string
): Seen {
  if ("limitMs" in data && data.limitMs !== undefined) {
    const { limitMs, observedMs, reason } = data;
    const overran = reason === "heartbeat_overran";
    const timed = (ms: number) =>
      overran
        ? formatRunTime(locale, ms)
        : formatUnit(locale, ms, "millisecond");
    const time = observedMs === undefined ? undefined : timed(observedMs);
    return {
      expected: word(overran ? "reason_value_at_most" : "reason_value_under", {
        limit: timed(limitMs),
      }),
      ...(time !== undefined && {
        observed: time,
        said: { before: "", value: time },
      }),
    };
  }
  if (!("expected" in data || "observed" in data)) {
    return {};
  }
  const { assertion, expected, observed } = data;
  const inLine = (value: string) =>
    value.replace(lineBreaking, " ").trim() || word("reason_value_empty");
  const label = assertion && word(assertionLabels[assertion.kind]);
  const wanted = (value: string) => {
    if (assertion) {
      return `${label} ${inOrder(inLine(assertionRule(assertion, value)), locale)}`;
    }
    const limit = limitOf(value);
    return limit
      ? word(limit.id, { limit: limit.limit })
      : inOrder(inLine(value), locale);
  };
  const seen = observed === undefined ? undefined : inLine(observed);
  const said =
    assertion && label && bodyRules.has(assertion.kind)
      ? { before: `${lowered(label)} `, value: inLine(expected ?? "") }
      : seen !== undefined && { before: "", value: seen };
  return {
    ...(expected !== undefined && { expected: wanted(expected) }),
    ...(seen !== undefined && { observed: inOrder(seen, locale) }),
    ...(said && { said }),
  };
}

const settingsSentences: Readonly<Partial<Record<Payload["type"], MessageId>>> =
  {
    "monitor.readable": "channel_text_readable",
    "monitor.unreadable": "channel_text_unreadable",
  };

const installSentences = {
  "checks.failing": "channel_text_checks_failing",
  "checks.recovered": "channel_text_checks_recovered",
  "network.recovered": "channel_text_network_recovered",
} as const;

const probeSentences = {
  "probe.reporting": "channel_text_probe_reporting",
  "probe.silent": "channel_text_probe_silent",
} as const;
const outdatedWording = {
  sentence: "channel_text_probe_outdated",
  subject: "channel_subject_probe_outdated",
} as const;

/** What a probe's notice says: one too old for some monitors asks for an upgrade, and did not go silent. */
const probeWording = ({
  data,
  type,
}: Extract<Payload, { type: keyof typeof probeSentences }>): {
  readonly sentence: MessageId;
  readonly subject: MessageId;
} =>
  type === "probe.silent" && data.outdated
    ? outdatedWording
    : { sentence: probeSentences[type], subject: subjects[type] };

/** What a job that reported its own failure carried, a line for each part it gave. */
function failureLines(
  failure: { exitCode?: number; message?: string } | undefined,
  line: (label: MessageId, value: string) => string
): string[] {
  const lines: string[] = [];
  if (failure?.exitCode !== undefined) {
    lines.push(line("channel_line_exit_code", String(failure.exitCode)));
  }
  if (failure?.message !== undefined) {
    lines.push(line("channel_line_message", failure.message));
  }
  return lines;
}

/** How a text writes a label with its value, and an instant. */
interface Writers {
  readonly line: (label: MessageId, value: string) => string;
  readonly when: (iso: string) => string;
}

/** A probe gone silent, or reporting again. */
function aboutProbe(
  notification: Extract<Payload, { type: "probe.reporting" | "probe.silent" }>,
  messages: ReturnType<typeof createMessages>,
  { line, when }: Writers
): NotificationText {
  const { lastHeardAt, probe } = notification.data;
  const { sentence, subject } = probeWording(notification);
  return {
    lines: [
      line("channel_line_probe", probe.name),
      line("channel_line_last_heard", when(lastHeardAt)),
      line("channel_line_time", when(notification.timestamp)),
    ],
    links: [],
    sentence: messages._(sentence),
    subject: messages._(subject, { probe: probe.name }),
  };
}

/** Another channel not delivering, with what its receiver answered and the subject of the first message it did not take, or delivering again. */
function aboutChannel(
  notification: Extract<
    Payload,
    { type: "channel.failing" | "channel.recovered" }
  >,
  messages: ReturnType<typeof createMessages>,
  { line, locale, when }: Writers & { readonly locale: Locale }
): NotificationText {
  const { channel } = notification.data;
  const time = line("channel_line_time", when(notification.timestamp));
  const named = line("channel_line_channel", channel.name);
  if (notification.type === "channel.recovered") {
    return {
      lines: [named, time],
      links: [],
      sentence: messages._("channel_text_channel_recovered"),
      subject: messages._(subjects[notification.type], {
        channel: channel.name,
      }),
    };
  }
  const { error, lost, observed, reason } = notification.data;
  const words = (why: ReasonName) => lowered(messages._(reasonMessageId(why)));
  const name = lost.name ?? "";
  const known: Readonly<Record<string, MessageId>> = subjects;
  const about = known[lost.type];
  const said = about
    ? messages._(about, {
        channel: name,
        monitor: name,
        probe: name,
        reason: lost.reason ? words(lost.reason) : "",
      })
    : name;
  return {
    lines: [
      named,
      ...(observed === undefined
        ? []
        : [line("channel_line_observed", observed)]),
      ...(error === undefined
        ? []
        : [
            line(
              "channel_line_error",
              inOrder(error.replace(lineBreaking, " ").trim(), locale)
            ),
          ]),
      line("channel_line_not_delivered", said),
      time,
    ],
    links: [],
    sentence: messages._("channel_text_channel_failing"),
    subject: messages._(subjects[notification.type], {
      channel: channel.name,
      reason:
        observed === undefined
          ? words(reason)
          : messages._("channel_reason_status", { value: observed }),
    }),
  };
}

/** What says why: a recovery whose channel heard nothing of the outage carries what the down notification would have said. */
const toldOf = ({
  data,
}: Exclude<Payload, { type: "channel.failing" }>): Told =>
  ("down" in data && data.down) || data;

const subjectOf = (
  notification: Exclude<Payload, { type: "channel.failing" | "channel.test" }>
): MessageId =>
  toldOf(notification) === notification.data
    ? subjects[notification.type]
    : "channel_subject_was_down";

/** What expires, the time it has left and when, for a certificate or a domain. */
function expiryLines(
  { locale, notification }: ChannelPayload,
  line: (label: MessageId, value: string) => string,
  when: (iso: string) => string
): string[] {
  const lines: string[] = [];
  /** What has expired has no time left to give. */
  const timeLeft = (endsAt: string) => {
    const left = Date.parse(endsAt) - Date.parse(notification.timestamp);
    if (left > 0) {
      lines.push(line("channel_line_time_left", formatTimeLeft(locale, left)));
    }
  };
  if ("certificate" in notification.data) {
    const { intermediate, notAfter } = notification.data.certificate;
    if (intermediate !== undefined) {
      lines.push(line("channel_line_certificate", intermediate));
    }
    timeLeft(notAfter);
    lines.push(line("channel_line_expires_at", when(notAfter)));
  }
  if ("domain" in notification.data) {
    const { expiresAt, name } = notification.data.domain;
    lines.push(line("channel_line_domain", name));
    timeLeft(expiresAt);
    lines.push(line("channel_line_registration_expires", when(expiresAt)));
  }
  return lines;
}

/** What the install says of itself, about no monitor and no probe. */
type InstallNotification = Extract<
  ChannelPayload["notification"],
  { type: `checks.${string}` | "network.recovered" }
>;

function isOfInstall(
  notification: ChannelPayload["notification"]
): notification is InstallNotification {
  return (
    notification.type.startsWith("checks.") ||
    notification.type === "network.recovered"
  );
}

function installLines(
  notification: InstallNotification,
  line: (label: MessageId, value: string) => string,
  when: (iso: string) => string
): string[] {
  const { data, timestamp } = notification;
  if ("lastRecordedAt" in data) {
    const time = line("channel_line_time", when(timestamp));
    return data.lastRecordedAt === null
      ? [time]
      : [line("channel_line_last_recorded", when(data.lastRecordedAt)), time];
  }
  return [
    line("channel_line_from", when(data.from)),
    line("channel_line_to", when(data.to)),
    line("channel_line_not_judged", String(data.monitorsNotJudged)),
  ];
}

/** How long the monitor has been down, or was. */
function durationLines(
  { data }: Payload,
  locale: Locale,
  line: (label: MessageId, value: string) => string
): string[] {
  if ("downForMs" in data) {
    return [
      line("channel_line_down_for", formatDuration(locale, data.downForMs)),
    ];
  }
  return "downtimeMs" in data
    ? [line("channel_line_downtime", formatDuration(locale, data.downtimeMs))]
    : [];
}

/** The text of one notification in the payload's language. */
export async function notificationText(
  payload: ChannelPayload
): Promise<NotificationText> {
  const { locale, notification, time } = payload;
  const messages = createMessages(locale, await loadCatalog(locale));
  const line = (label: MessageId, value: string) =>
    messages._(label, { value });
  const when = (iso: string) =>
    formatDateTimeWithZone(locale, Date.parse(iso), time);
  if (notification.type === "channel.test") {
    return {
      lines: [
        line("channel_line_channel", notification.data.channel.name),
        line("channel_line_time", when(notification.timestamp)),
      ],
      links: [],
      sentence: messages._("channel_text_test"),
      subject: messages._("channel_subject_test"),
    };
  }
  if (
    notification.type === "channel.failing" ||
    notification.type === "channel.recovered"
  ) {
    return aboutChannel(notification, messages, { line, locale, when });
  }
  if (isOfInstall(notification)) {
    return {
      lines: installLines(notification, line, when),
      links: [],
      sentence: messages._(installSentences[notification.type]),
      subject: messages._(subjects[notification.type]),
    };
  }
  if (
    notification.type === "probe.silent" ||
    notification.type === "probe.reporting"
  ) {
    return aboutProbe(notification, messages, { line, when });
  }
  const { monitor } = notification.data;
  const lines: string[] = [];
  if (monitor.target !== null) {
    lines.push(line("channel_line_target", monitor.target));
  }
  const told = toldOf(notification);
  const { expected, observed, said } = seenBy(told, locale, (id, values) =>
    messages._(id, values)
  );
  if (expected) {
    lines.push(line("channel_line_expected", expected));
  }
  if (observed) {
    lines.push(line("channel_line_observed", observed));
  }
  if ("locations" in notification.data && notification.data.locations) {
    const names = notification.data.locations.map(
      (location) => location.name ?? messages._("monitor_location_main")
    );
    lines.push(line("channel_line_locations", joinNames(locale, names)));
  }
  if ("failure" in notification.data) {
    lines.push(...failureLines(notification.data.failure, line));
  }
  lines.push(...durationLines(notification, locale, line));
  lines.push(...expiryLines(payload, line, when));
  lines.push(line("channel_line_time", when(notification.timestamp)));
  // The operator's own words come last, so a channel's length cut takes them before the reason.
  const description =
    monitor.description === undefined
      ? undefined
      : line("channel_line_description", monitor.description);
  if (description !== undefined) {
    lines.push(description);
  }
  const links: TextLink[] = [];
  const link = (label: MessageId, words: MessageId, url: string) =>
    links.push({ line: line(label, url), url, words: messages._(words) });
  if (monitor.adminUrl !== undefined) {
    link("channel_line_link", "channel_link_monitor", monitor.adminUrl);
  }
  if ("incidentUrl" in notification.data && notification.data.incidentUrl) {
    link(
      "channel_line_open_incident",
      "channel_link_open_incident",
      notification.data.incidentUrl
    );
  }
  /** Why, with the value that says it best: what the check saw, or the job's or the alerting tool's own words. */
  const why = () => {
    if (!("reason" in told)) {
      return "";
    }
    const { reason } = told;
    const words = lowered(
      messages._(
        reasonMessageId(
          reason,
          "checkType" in monitor ? monitor.checkType : undefined
        )
      )
    );
    const { failure } =
      "failure" in notification.data
        ? notification.data
        : { failure: undefined };
    const message = failure?.message?.replace(lineBreaking, " ");
    if (!(said || message)) {
      return words;
    }
    const value = said
      ? said.before + inOrder(clip(said.value, subjectValueMax), locale)
      : clip(message ?? "", subjectValueMax);
    return reason === "unexpected_status"
      ? messages._("channel_reason_status", { value })
      : messages._("channel_reason_seen", { reason: words, value });
  };
  const { sentence, subject } = wordsOf(notification);
  return {
    description,
    lines,
    links,
    ...(sentence && { sentence: messages._(sentence) }),
    subject: messages._(subject, {
      monitor: monitor.name,
      reason: why(),
    }),
  };
}

/** The text as one plain-text body: its sentence and a blank line when it has one, the lines, then a label-value line for each link. */
export function plainText(text: NotificationText): string {
  const lines = [...text.lines, ...text.links.map((each) => each.line)];
  return `${text.sentence ? `${text.sentence}\n\n` : ""}${lines.join("\n")}\n`;
}

/** The chat form of a notification without its links, which each chat channel writes after it in its own markup: the subject as its first line, a blank line, then the plain-text body. */
export function chatText(text: NotificationText): string {
  return `${text.subject}\n\n${plainText({ ...text, links: [] }).trimEnd()}`;
}

/** The text with `&`, `<` and `>` as entities, which Slack (its formatting off too), Google Chat and Telegram read back as typed, so a name makes no link, mention or tag. */
export function escaped(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * A URL is left whole for its reader to link, as is a `_` inside a word. No backslash stops a tag,
 * a mention, a hashtag or the middle of a link, so a space no one sees parts those.
 */
const markup =
  /(https?:\/\/(?:(?!\]\()[^\s<])+)|([*~`]|_(?![A-Za-z0-9])|(?<![A-Za-z0-9])_)|#|<(?=\S)|(?<![A-Za-z0-9])@|\](?=\()/g;

/** A space no one sees, which parts a character from what would give it a meaning. */
const zeroWidthSpace = "\u200B";

/** The text as markdown that shows it as typed, so a monitor's name or a job's message formats nothing, links nothing and calls no one. */
export function escapedMarkdown(text: string, backslashes = true): string {
  return text.replace(
    markup,
    (match, url: string | undefined, mark: string | undefined) => {
      if (url !== undefined) {
        return url;
      }
      if (mark !== undefined) {
        return backslashes ? `\\${mark}` : mark;
      }
      return `${match}${zeroWidthSpace}`;
    }
  );
}

const ellipsis = "…";

/** The text cut to at most `max` units as `measure` counts them (UTF-16 code units by default), ending in an ellipsis when cut. A cut falls between graphemes, so a letter keeps its marks and a flag stays whole. */
export function clip(
  text: string,
  max: number,
  measure: (text: string) => number = (each) => each.length
): string {
  if (measure(text) <= max) {
    return text;
  }
  const characters = Array.from(
    new Intl.Segmenter().segment(text),
    ({ segment }) => segment
  );
  const fits = (count: number) =>
    measure(characters.slice(0, count).join("") + ellipsis) <= max;
  // The most characters that fit with the ellipsis, by halving.
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return characters.slice(0, low).join("") + ellipsis;
}
