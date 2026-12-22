/**
 * The email channel: the
 * notification's text as one message over SMTP, its plain-text part and an
 * HTML part that shows the same lines. Its own delivery path reports its own
 * failures: a refused message is a failed attempt, never a silent success.
 * Direct-to-MX is never offered.
 */
import { assertionRule } from "@/shared/domain/assertions.ts";
import {
  type ChannelValues,
  emailDeclaration,
  recipientsOf,
  type SmtpSecurity,
  senderOf,
  smtpSecurities,
} from "@/shared/schemas/channel.ts";
import type {
  ChannelPayload,
  MailMessage,
  NotificationChannel,
  Transport,
} from "./channel.ts";
import { mailHtml } from "./html.ts";
import {
  type NotificationText,
  notificationText,
  plainText,
  withoutIsolates,
} from "./text.ts";

/** Sends one message over the channel's SMTP server; auth mail (server/auth/mail.ts) sends its own text through it. */
export function sendMail(
  values: ChannelValues,
  message: MailMessage,
  transport: Transport
): Promise<void> {
  // A channel stored with a provider transport, which the email channel no longer has, has no host; nodemailer would try localhost.
  if (!values.host) {
    return Promise.reject(new Error("the channel has no SMTP server"));
  }
  const security: SmtpSecurity =
    smtpSecurities.find((each) => each === values.security) ?? "starttls";
  // AUTH never crosses a plain connection, whatever is stored.
  const username =
    security === "none" || !values.username ? undefined : values.username;
  return transport.smtp(
    {
      host: values.host,
      password: username === undefined ? undefined : values.password,
      port: Number(values.port),
      security,
      username,
    },
    message
  );
}

/** The machine value of the Expected line: an assertion's whole rule, since its value alone would part from its path in an Arabic line. */
function expectedToken(
  data: ChannelPayload["notification"]["data"]
): string | undefined {
  if (!("expected" in data) || data.expected === undefined) {
    return;
  }
  return data.assertion
    ? assertionRule(data.assertion, data.expected)
    : data.expected;
}

/** A notification's HTML part: its subject as the heading, a monitor's description as prose, the other lines with the machine value of each left to right, and each link as a button with its words. */
export function notificationHtml(
  payload: ChannelPayload,
  text: NotificationText
): string {
  const { locale, notification } = payload;
  const monitor =
    "monitor" in notification.data ? notification.data.monitor : undefined;
  const { data } = notification;
  const tokens = [
    monitor?.target,
    expectedToken(data),
    "observed" in data ? data.observed : undefined,
  ].flatMap((each) => each || []);
  return mailHtml({
    buttons: text.links.map(({ url, words }) => ({ url, words })),
    heading: text.subject,
    lines: text.lines
      .filter((line) => line !== text.description)
      .map(withoutIsolates)
      .map((line) => ({
        text: line,
        token: tokens.find((each) => line.endsWith(each)),
      })),
    locale,
    sentence: text.sentence,
    subject: text.subject,
    update: monitor?.description,
  });
}

export const emailChannel: NotificationChannel = {
  declaration: emailDeclaration,
  generate: {},
  send: async (values, payload, transport) => {
    const from = senderOf(values.from ?? "");
    if (!from) {
      throw new Error("the channel's sender is not an address");
    }
    const text = await notificationText(payload);
    const message: MailMessage = {
      from,
      html: notificationHtml(payload, text),
      id: payload.id,
      subject: text.subject,
      text: plainText(text),
      to: recipientsOf(values.to ?? ""),
    };
    return sendMail(values, message, transport);
  },
};
