/**
 * The team chats beside Slack, Discord, Telegram, Teams and Google Chat: each
 * posts the notification's chat text in the markup its platform reads, with
 * each link the words that open it.
 */
import {
  type ChannelDeclaration,
  matrixDeclaration,
  mattermostDeclaration,
  rocketchatDeclaration,
  webexDeclaration,
  zulipDeclaration,
} from "@/shared/schemas/channel.ts";
import { jsonHeaders, type NotificationChannel } from "./channel.ts";
import {
  chatText,
  escapedMarkdown,
  type NotificationText,
  notificationText,
} from "./text.ts";

/** The chat text and its links in markdown; a chat that reads no backslash escape says so. */
function markdownOf(text: NotificationText, backslashes?: boolean): string {
  return [
    escapedMarkdown(chatText(text), backslashes),
    ...text.links.map(({ url, words }) => `[${words}](${url})`),
  ].join("\n");
}

/** A channel whose incoming webhook takes markdown as `text`. */
function webhookChat(
  declaration: ChannelDeclaration,
  backslashes?: boolean
): NotificationChannel {
  return {
    declaration,
    generate: {},
    send: async (values, payload, transport) => {
      const text = await notificationText(payload);
      await transport.post(values.url ?? "", {
        body: JSON.stringify({ text: markdownOf(text, backslashes) }),
        headers: jsonHeaders,
      });
    },
  };
}

export const mattermostChannel = webhookChat(mattermostDeclaration);
export const rocketchatChannel = webhookChat(rocketchatDeclaration);
export const zulipChannel = webhookChat(zulipDeclaration, false);

const trailingSlashes = /\/+$/;

export const matrixChannel: NotificationChannel = {
  declaration: matrixDeclaration,
  generate: {},
  send: async (values, payload, transport) => {
    const text = await notificationText(payload);
    const server = (values.server ?? "").replace(trailingSlashes, "");
    const room = encodeURIComponent(values.roomId ?? "");
    const links = text.links.map(
      ({ url, words }) =>
        `<br><a href="${Bun.escapeHTML(url)}">${Bun.escapeHTML(words)}</a>`
    );
    // The transaction id is the notification's, so a retry of a message that arrived adds no second one.
    await transport.post(
      `${server}/_matrix/client/v3/rooms/${room}/send/m.room.message/${payload.id}`,
      {
        body: JSON.stringify({
          body: [chatText(text), ...text.links.map((each) => each.line)].join(
            "\n"
          ),
          format: "org.matrix.custom.html",
          formatted_body:
            Bun.escapeHTML(chatText(text)).replaceAll("\n", "<br>") +
            links.join(""),
          msgtype: "m.text",
        }),
        headers: { ...jsonHeaders, authorization: `Bearer ${values.token}` },
        method: "PUT",
      }
    );
  },
};

export const webexChannel: NotificationChannel = {
  declaration: webexDeclaration,
  generate: {},
  send: async (values, payload, transport) => {
    const text = await notificationText(payload);
    await transport.post("https://webexapis.com/v1/messages", {
      body: JSON.stringify({
        // Webex keeps a line break only after two spaces.
        markdown: markdownOf(text).replaceAll("\n", "  \n"),
        roomId: values.roomId,
      }),
      headers: { ...jsonHeaders, authorization: `Bearer ${values.token}` },
    });
  },
};
