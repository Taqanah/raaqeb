/**
 * Google Chat: the notification as a card (`cardsV2`) posted to a space's
 * incoming webhook: the subject as the card's title, the sentence and the
 * lines as one paragraph with the HTML Chat reads escaped, the admin links
 * as buttons that open them, and the whole as plain text in `fallbackText`
 * for a phone's notification, where the card is not shown.
 */
import { googlechatDeclaration } from "@/shared/schemas/channel.ts";
import { jsonHeaders, type NotificationChannel } from "./channel.ts";
import { chatText, escaped, notificationText } from "./text.ts";

export const googlechatChannel: NotificationChannel = {
  declaration: googlechatDeclaration,
  generate: {},
  send: async (values, payload, transport) => {
    const text = await notificationText(payload);
    const buttons = text.links.map(({ url, words }) => ({
      onClick: { openLink: { url } },
      text: words,
    }));
    await transport.post(values.url ?? "", {
      body: JSON.stringify({
        cardsV2: [
          {
            card: {
              // The title is plain text, so the subject goes in as typed.
              header: { title: text.subject },
              sections: [
                {
                  widgets: [
                    {
                      textParagraph: {
                        text: [
                          ...(text.sentence ? [text.sentence, ""] : []),
                          ...text.lines,
                        ]
                          .map(escaped)
                          .map((line) => line.replaceAll("\n", "<br>"))
                          .join("<br>"),
                      },
                    },
                    ...(buttons.length === 0
                      ? []
                      : [{ buttonList: { buttons } }]),
                  ],
                },
              ],
            },
          },
        ],
        fallbackText: [
          chatText(text),
          ...text.links.map((link) => link.line),
        ].join("\n"),
      }),
      headers: jsonHeaders,
    });
  },
};
