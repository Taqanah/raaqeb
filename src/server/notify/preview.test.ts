import { describe, expect, test } from "bun:test";
import {
  formatDateTimeWithZone,
  formatDuration,
  type TimeOptions,
} from "@/shared/i18n/format.ts";
import {
  type ChannelType,
  channelTypes,
  type NotificationLink,
  type NotificationPreview,
} from "@/shared/schemas/channel.ts";
import {
  type NotificationPayload,
  notificationPayloadSchema,
} from "@/shared/schemas/notification.ts";
import type { MailMessage, Transport } from "./channel.ts";
import { recordPosts } from "./fixture.ts";
import { type PreviewContext, previewNotifications } from "./preview.ts";
import { notificationChannels } from "./registry.ts";

const now = Date.parse("2026-10-01T09:00:00.000Z");
const utc: TimeOptions = {
  calendar: "gregorian",
  clock: "24h",
  timeZone: "UTC",
};
const riyadh: TimeOptions = {
  calendar: "gregorian",
  clock: "12h",
  timeZone: "Asia/Riyadh",
};
const address = "https://status.example.com";

const english: PreviewContext = {
  locale: "en",
  publicAddress: address,
  time: utc,
};

function byType(
  previews: readonly NotificationPreview[],
  type: NotificationPreview["type"]
): NotificationPreview {
  const found = previews.find((each) => each.type === type);
  if (!found) {
    throw new Error(`no preview of ${type}`);
  }
  return found;
}

/** The notifications the preview was built from, read back from the webhook's bodies. */
async function samples(
  context: PreviewContext
): Promise<NotificationPayload[]> {
  const previews = await previewNotifications("webhook", context, now);
  return previews.map((each) =>
    notificationPayloadSchema.parse(JSON.parse(each.body))
  );
}

const sampleId = "00000000-0000-7000-8000-000000000000";
/** The keys of the alerts a sample resolves, as an issue's body carries them. */
const keys = [
  `${sampleId}:down`,
  `${sampleId}:degraded`,
  `probe:${sampleId}:silent`,
]
  .map((key) => `<!-- raaqeb:${key} -->`)
  .join("");

/** A transport that keeps every POST and every mail a send makes. */
function recording(resolves: boolean): {
  readonly mails: MailMessage[];
  readonly posts: { body: string; url: string }[];
  readonly transport: Transport;
} {
  const { posts, transport } = recordPosts(now);
  const mails: MailMessage[] = [];
  return {
    mails,
    posts,
    transport: {
      ...transport,
      // An issue tracker with every alert's issue open once it is resolved, and none before.
      json: (url, request) => {
        if (request.body !== undefined) {
          posts.push({ body: request.body, headers: request.headers, url });
        }
        const issues = resolves
          ? [{ body: keys, description: keys, iid: 1, number: 1 }]
          : [];
        return Promise.resolve(url.endsWith("/user") ? {} : issues);
      },
      smtp: (_server, message) => {
        mails.push(message);
        return Promise.resolve();
      },
    },
  };
}

/** Values each type's send needs to reach a recording transport. */
const values: Readonly<Record<ChannelType, Record<string, string>>> = {
  datadog: { apiKey: "k", site: "datadoghq.com" },
  discord: { url: "https://discord.example.com/api/webhooks/1/t" },
  email: {
    from: "alerts@example.com",
    host: "smtp.example.com",
    port: "587",
    security: "starttls",
    to: "ops@example.com",
  },
  gitea: { repository: "https://gitea.example.com/o/r", token: "t" },
  github: { repository: "https://github.com/o/r", token: "t" },
  gitlab: { authorizationKey: "k", url: "https://gitlab.example.com/x" },
  gitlabissues: { repository: "https://gitlab.example.com/o/r", token: "t" },
  googlechat: {
    url: "https://chat.googleapis.example.com/v1/spaces/S/messages?key=k&token=t",
  },
  gotify: { server: "https://gotify.example.com", token: "t" },
  ilert: { integrationKey: "k" },
  incidentio: { token: "t", url: "https://incidentio.example.com/x" },
  jsm: { apiKey: "k" },
  matrix: { roomId: "!r:e", server: "https://matrix.example.com", token: "t" },
  mattermost: { url: "https://mattermost.example.com/hooks/x" },
  newrelic: { licenseKey: "k", region: "us" },
  ntfy: { server: "https://ntfy.example.com", topic: "ops" },
  pagerduty: { routingKey: "R0uT1nGk3yR0uT1nGk3yR0uT1nGk3yAb" },
  pushover: { token: "t", userKey: "u" },
  rocketchat: { url: "https://rocketchat.example.com/hooks/x/y" },
  signl4: { url: "https://signl4.example.com/webhook/s" },
  slack: { url: "https://hooks.slack.example.com/services/T/B/x" },
  splunk: { token: "t", url: "https://splunk.example.com:8088/event" },
  squadcast: { url: "https://squadcast.example.com/x" },
  teams: { url: "https://teams.example.com/workflows/1/triggers/manual" },
  telegram: { botToken: "1:x", chatId: "1" },
  twilio: { accountSid: "AC", authToken: "t", phone: "+1", sender: "R" },
  webex: { roomId: "r", token: "t" },
  webhook: { secret: `whsec_${"A".repeat(43)}=`, url: "https://example.com" },
  zulip: { url: "https://zulip.example.com/api/v1/external/slack_incoming" },
};

/** The types that show a title, a text and links in a form of their own, each somewhere in the body. */
const ownForms = new Set<ChannelType>([
  "datadog",
  "gitea",
  "github",
  "gitlab",
  "gitlabissues",
  "gotify",
  "ilert",
  "incidentio",
  "jsm",
  "newrelic",
  "pushover",
  "signl4",
  "splunk",
  "squadcast",
]);

type Carried = Omit<NotificationPreview, "type">;

/** A chat message read as its receiver shows it: the text before the links, with `readBack` undoing its markup's escapes, and each link's words and URL as `link` finds them on the lines after it. */
function chatOf(
  message: string,
  link: RegExp,
  readBack: (text: string) => string
): Carried {
  const links: NotificationLink[] = [];
  const body = message.replace(link, (_, url: string, words: string) => {
    links.push({ url: readBack(url), words: readBack(words) });
    return "";
  });
  return {
    body: readBack(body),
    buttons: [],
    html: undefined,
    links,
    subject: undefined,
  };
}

const htmlEntities = /&(lt|gt|quot|amp);/g;
const htmlCharacters: Readonly<Record<string, string>> = {
  amp: "&",
  gt: ">",
  lt: "<",
  quot: '"',
};

/** What a type's send carried, as the preview shows it: the subject apart, the text, and the links or buttons. */
async function carried(
  type: ChannelType,
  notification: NotificationPayload,
  context: PreviewContext
): Promise<Carried> {
  const { mails, posts, transport } = recording(
    notification.type === "monitor.recovered" ||
      notification.type === "monitor.degraded_ended" ||
      notification.type === "probe.reporting"
  );
  await notificationChannels[type].send(
    values[type],
    { id: "n1", locale: context.locale, notification, time: context.time },
    transport
  );
  const [mail] = mails;
  if (mail) {
    return {
      body: mail.text,
      buttons: [],
      html: mail.html,
      links: [],
      subject: mail.subject,
    };
  }
  if (type === "twilio") {
    return {
      body: new URLSearchParams(posts[0]?.body).get("Body") ?? "",
      buttons: [],
      html: undefined,
      links: [],
      subject: undefined,
    };
  }
  const sent = JSON.parse(posts[0]?.body ?? "{}");
  switch (type) {
    case "telegram":
      return chatOf(sent.text, /\n<a href="([^"]*)">([^<]*)<\/a>/g, (text) =>
        text.replace(
          htmlEntities,
          (_, name: string) => htmlCharacters[name] ?? ""
        )
      );
    case "matrix":
      return chatOf(
        sent.formatted_body.replaceAll("<br>", "\n").replaceAll("&#x27;", "'"),
        /\n<a href="([^"]*)">([^<]*)<\/a>/g,
        (text) =>
          text.replace(
            htmlEntities,
            (_, name: string) => htmlCharacters[name] ?? ""
          )
      );
    case "mattermost":
    case "rocketchat":
    case "webex":
    case "zulip":
      return chatOf(
        (sent.text ?? sent.markdown)
          .replaceAll("  \n", "\n")
          .replace(/\n\[(.*?)\]\((.*?)\)/g, "\n[$2]($1)"),
        /\n\[(.*?)\]\((.*?)\)/g,
        (text) => text.replace(/\\(.)/g, "$1")
      );
    case "slack":
      return chatOf(sent.text, /\n<([^|>]*)\|([^>]*)>/g, (text) =>
        text
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&amp;", "&")
      );
    case "discord":
      // Discord's link is the words, then the URL: swapped to the order the others give.
      return chatOf(
        sent.content.replace(/\n\[(.*?)\]\(<(.*?)>\)/g, "\n[$2]($1)"),
        /\n\[(.*?)\]\((.*?)\)/g,
        (text) => text.replace(/\\(.)/g, "$1")
      );
    case "ntfy":
      return {
        body: sent.message,
        buttons: (sent.actions ?? []).map(
          (each: { label: string; url: string }) => ({
            url: each.url,
            words: each.label,
          })
        ),
        html: undefined,
        links: [],
        subject: sent.title,
      };
    case "googlechat": {
      // The card's title, its paragraph with HTML's line breaks and entities read back, and its buttons.
      const { header, sections } = sent.cardsV2[0].card;
      const [text, buttons] = sections[0].widgets;
      return {
        body: (text.textParagraph.text as string)
          .replaceAll("<br>", "\n")
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&amp;", "&"),
        buttons: (buttons?.buttonList.buttons ?? []).map(
          (each: { onClick: { openLink: { url: string } }; text: string }) => ({
            url: each.onClick.openLink.url,
            words: each.text,
          })
        ),
        html: undefined,
        links: [],
        subject: header.title,
      };
    }
    case "teams": {
      // The title, the sentence, then the lines, which the preview shows as text with the sentence apart; markdown's escapes read back.
      const [title, sentence, ...lines] = (
        sent.attachments[0].content.body as { text: string }[]
      ).map((each) => each.text.replace(/\\(.)/g, "$1"));
      return {
        body: `${sentence}\n\n${lines.join("\n")}`,
        buttons: (sent.attachments[0].content.actions ?? []).map(
          (each: { title: string; url: string }) => ({
            url: each.url,
            words: each.title,
          })
        ),
        html: undefined,
        links: [],
        subject: title,
      };
    }
    case "pagerduty":
      return {
        body: sent.payload.custom_details.details,
        buttons: (sent.links ?? []).map(
          (each: { href: string; text: string }) => ({
            url: each.href,
            words: each.text,
          })
        ),
        html: undefined,
        links: [],
        subject: sent.payload.summary,
      };
    default:
      return {
        // incident.io's markdown line breaks read back.
        body: JSON.stringify(sent).replaceAll("  \\n", "\\n"),
        buttons: [],
        html: undefined,
        links: [],
        subject: undefined,
      };
  }
}

describe("the notification preview", () => {
  test("a channel previews down, its reminder, recovered, degraded started, degraded ended, certificate expiring, domain expiring, and a probe gone silent and reporting again", async () => {
    for (const type of channelTypes) {
      // biome-ignore lint/performance/noAwaitInLoops: nine types, one after the other
      const previews = await previewNotifications(type, english, now);
      expect(previews.map((each) => each.type)).toEqual([
        "monitor.down",
        "monitor.reminder",
        "monitor.recovered",
        "monitor.degraded_started",
        "monitor.degraded_ended",
        "monitor.certificate_expiring",
        "monitor.domain_expiring",
        "probe.silent",
        "probe.reporting",
      ]);
    }
  });

  test("each preview shows what its type's own send carries for the same notification", async () => {
    const contexts: PreviewContext[] = [
      english,
      { locale: "ar", publicAddress: address, time: riyadh },
      { ...english, publicAddress: "http://localhost:3000" },
    ];
    const cases = contexts.flatMap((context) =>
      channelTypes.map((type) => ({ context, type }))
    );
    await Promise.all(
      cases.map(async ({ context, type }) => {
        const [notifications, previews] = await Promise.all([
          samples(context),
          previewNotifications(type, context, now),
        ]);
        const sent = await Promise.all(
          notifications.map((each) => carried(type, each, context))
        );
        expect(previews).toHaveLength(9);
        expect(sent).toHaveLength(9);
        for (const [index, preview] of previews.entries()) {
          const carriedText = sent[index];
          if (ownForms.has(type)) {
            const body = carriedText?.body ?? "";
            for (const part of [
              preview.subject ?? "",
              preview.body,
              ...preview.buttons.map((each) => each.url),
            ]) {
              expect(part).not.toBe("");
              expect(body).toContain(JSON.stringify(part).slice(1, -1));
            }
          } else if (type === "webhook") {
            expect(JSON.parse(preview.body)).toEqual(
              JSON.parse(carriedText?.body ?? "")
            );
            expect(preview.subject).toBeUndefined();
          } else {
            const { type: _, ...shown } = preview;
            expect(shown).toEqual(carriedText ?? shown);
          }
        }
      })
    );
  });

  test("the text is in the channel language, about a sample monitor and target, at now on the install's clock", async () => {
    const arabic = byType(
      await previewNotifications(
        "telegram",
        { locale: "ar", publicAddress: undefined, time: riyadh },
        now
      ),
      "monitor.down"
    );
    expect(arabic.body).toContain("المراقبة متعطّلة.");
    expect(arabic.body).toContain("الهدف: https://example.com");
    expect(arabic.body).toContain(
      `الوقت: ${formatDateTimeWithZone("ar", now, riyadh)}`
    );
    const down = byType(
      await previewNotifications("slack", english, now),
      "monitor.down"
    );
    expect(down.body).toContain("Target: https://example.com");
    expect(down.body).toContain("Reason: Timed out");
    expect(down.body).toContain(
      `Time: ${formatDateTimeWithZone("en", now, utc)}`
    );
  });

  test("the samples carry a downtime, a time down, a slow response and a certificate's time left", async () => {
    const previews = await previewNotifications("slack", english, now);
    expect(byType(previews, "monitor.recovered").body).toContain(
      `Downtime: ${formatDuration("en", 12 * 60_000)}`
    );
    expect(byType(previews, "monitor.reminder").body).toContain(
      `Down for: ${formatDuration("en", 3_600_000)}`
    );
    expect(byType(previews, "monitor.degraded_started").body).toContain(
      "Reason: Slow response"
    );
    const certificate = byType(previews, "monitor.certificate_expiring").body;
    expect(certificate).toContain("Time left: 14 days");
    expect(certificate).toContain(
      `Expires: ${formatDateTimeWithZone("en", now + 14 * 86_400_000, utc)}`
    );
    const domain = byType(previews, "monitor.domain_expiring").body;
    expect(domain).toContain("Domain: example.com");
    expect(domain).toContain("Time left: 30 days");
    expect(domain).toContain(
      `Expires: ${formatDateTimeWithZone("en", now + 30 * 86_400_000, utc)}`
    );
    const lastHeard = formatDateTimeWithZone("en", now - 2 * 60_000, utc);
    expect(byType(previews, "probe.silent").body).toContain(lastHeard);
  });

  test("the links start from the stored public address, and an install with none shows no link", async () => {
    const sampleLinks: NotificationLink[] = [
      {
        url: `${address}/admin/monitors/00000000-0000-7000-8000-000000000000`,
        words: "Open the monitor",
      },
      {
        url: `${address}/admin/incidents/new?monitor=00000000-0000-7000-8000-000000000000`,
        words: "Open an incident",
      },
    ];
    const linked = byType(
      await previewNotifications("slack", english, now),
      "monitor.down"
    );
    expect(linked.links).toEqual(sampleLinks);
    expect(linked.buttons).toEqual([]);
    expect(linked.body).not.toContain(address);
    const unlinked = byType(
      await previewNotifications(
        "slack",
        { ...english, publicAddress: undefined },
        now
      ),
      "monitor.down"
    );
    expect(unlinked.links).toEqual([]);
    expect(unlinked.buttons).toEqual([]);
  });

  test("the webhook's preview is its machine payload, never localized", async () => {
    const previews = await previewNotifications(
      "webhook",
      { locale: "ar", publicAddress: address, time: riyadh },
      now
    );
    const down = notificationPayloadSchema.parse(
      JSON.parse(byType(previews, "monitor.down").body)
    );
    expect(down).toMatchObject({
      data: { monitor: { target: "https://example.com" }, reason: "timeout" },
      timestamp: new Date(now).toISOString(),
      type: "monitor.down",
    });
    expect(previews.map((each) => each.body).join("")).not.toContain(
      "انتهت مهلة الانتظار"
    );
  });
});
