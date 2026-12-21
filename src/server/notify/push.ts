/**
 * Pushover, Gotify and Twilio: a notification on a phone. The two apps get
 * the title and the text, louder for a monitor that is down; a text message is
 * billed by its length, so it carries the subject alone.
 */
import {
  gotifyDeclaration,
  pushoverDeclaration,
  twilioDeclaration,
} from "@/shared/schemas/channel.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import {
  jsonHeaders,
  type NotificationChannel,
  underServer,
} from "./channel.ts";
import { clip, notificationText, plainText } from "./text.ts";

const isDown = (notification: NotificationPayload): boolean =>
  notification.type === "monitor.down" ||
  notification.type === "monitor.reminder";

/** The most characters Pushover takes in a message and in a title. */
const pushoverMessageMax = 1024;
const pushoverTitleMax = 250;

export const pushoverChannel: NotificationChannel = {
  declaration: pushoverDeclaration,
  generate: {},
  send: async (values, payload, transport) => {
    const text = await notificationText(payload);
    // Pushover shows one link of its own; the next stays a line the cut spares.
    const [link, ...others] = text.links;
    const lines = others.map((each) => `\n${each.line}`).join("");
    await transport.post("https://api.pushover.net/1/messages.json", {
      body: JSON.stringify({
        message:
          clip(
            plainText({ ...text, links: [] }).trimEnd(),
            pushoverMessageMax - lines.length
          ) + lines,
        // High priority sounds through a user's quiet hours.
        priority: isDown(payload.notification) ? 1 : 0,
        title: clip(text.subject, pushoverTitleMax),
        token: values.token,
        url: link?.url,
        url_title: link?.words,
        user: values.userKey,
      }),
      headers: jsonHeaders,
    });
  },
};

export const gotifyChannel: NotificationChannel = {
  declaration: gotifyDeclaration,
  generate: {},
  send: async (values, payload, transport) => {
    const text = await notificationText(payload);
    const url = text.links[0]?.url;
    await transport.post(underServer(values.server, "/message"), {
      body: JSON.stringify({
        extras: url && { "client::notification": { click: { url } } },
        message: plainText(text).trimEnd(),
        // The Android app vibrates from 8 and only sounds from 4.
        priority: isDown(payload.notification) ? 8 : 5,
        title: text.subject,
      }),
      headers: { ...jsonHeaders, "x-gotify-key": values.token ?? "" },
    });
  },
};

export const twilioChannel: NotificationChannel = {
  declaration: twilioDeclaration,
  generate: {},
  send: async (values, payload, transport) => {
    const { accountSid = "", authToken = "", phone = "", sender = "" } = values;
    const { subject } = await notificationText(payload);
    // Only a Messaging Service's SID is this long; a sender ID may start with MG too.
    const from = sender.length === 34 ? "MessagingServiceSid" : "From";
    await transport.post(
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
      {
        body: new URLSearchParams({
          Body: subject,
          [from]: sender,
          To: phone,
        }).toString(),
        headers: {
          ...jsonHeaders,
          authorization: `Basic ${btoa(`${accountSid}:${authToken}`)}`,
          "content-type": "application/x-www-form-urlencoded",
        },
      }
    );
  },
};
