import { describe, expect, test } from "bun:test";
import { twilioDeclaration } from "@/shared/schemas/channel.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import type { NotificationChannel } from "./channel.ts";
import {
  recordPosts,
  sampleDown,
  sampleDownOf,
  sampleIncidentUrl,
  sampleMonitor,
  sampleSend,
} from "./fixture.ts";
import { gotifyChannel, pushoverChannel, twilioChannel } from "./push.ts";

const recovered: NotificationPayload = {
  data: { downtimeMs: 12 * 60_000, monitor: sampleMonitor },
  timestamp: "2026-09-25T19:01:00.000Z",
  type: "monitor.recovered",
};
const details =
  "The monitor is down.\n\nMonitor: API\nTarget: https://api.example.test/health\nReason: Timed out\nTime: Sep 25, 2026, 9:49 PM (GMT+3)";
const link = "https://status.example.test/admin/monitors/0199";

/** The one post a channel makes for a notification in English. */
async function posted(
  channel: NotificationChannel,
  values: Record<string, string>,
  notification: NotificationPayload
) {
  const { posts, transport } = recordPosts();
  await channel.send(values, sampleSend(notification, "en"), transport);
  const [post] = posts;
  if (!post || posts.length > 1) {
    throw new Error(`the channel made ${posts.length} posts`);
  }
  return post;
}

describe("Pushover", () => {
  const values = { token: "app", userKey: "user" };

  test("a down notification is high priority with the monitor's page as its link, and its recovery is not", async () => {
    const down = await posted(pushoverChannel, values, sampleDown);
    expect(down.url).toBe("https://api.pushover.net/1/messages.json");
    expect(JSON.parse(down.body)).toEqual({
      message: details,
      priority: 1,
      title: "API is down",
      token: "app",
      url: link,
      url_title: "Open the monitor",
      user: "user",
    });
    const up = await posted(pushoverChannel, values, recovered);
    expect(JSON.parse(up.body)).toMatchObject({
      priority: 0,
      title: "API is up again",
    });
  });

  test("a long message is cut to the 1024 characters Pushover takes, and keeps the open-incident line whole", async () => {
    const { body } = await posted(pushoverChannel, values, {
      data: {
        incidentUrl: sampleIncidentUrl,
        monitor: { ...sampleMonitor, target: `https://${"x".repeat(2000)}` },
        reason: "timeout",
      },
      timestamp: "2026-09-25T18:49:00.000Z",
      type: "monitor.down",
    });
    const { message } = JSON.parse(body);
    expect(message).toHaveLength(1024);
    expect(message).toEndWith(`…\nOpen an incident: ${sampleIncidentUrl}`);
  });
});

test("Gotify gets the title, the text with its links and a priority that vibrates for a down monitor, at a server under a path too", async () => {
  const values = { server: "https://push.example.test/gotify/", token: "app" };
  const down = await posted(gotifyChannel, values, sampleDown);
  expect(down.url).toBe("https://push.example.test/gotify/message");
  expect(down.headers["x-gotify-key"]).toBe("app");
  expect(JSON.parse(down.body)).toEqual({
    extras: { "client::notification": { click: { url: link } } },
    message: `${details}\nLink: ${link}`,
    priority: 8,
    title: "API is down",
  });
  const up = await posted(gotifyChannel, values, recovered);
  expect(JSON.parse(up.body)).toMatchObject({
    priority: 5,
    title: "API is up again",
  });
});

describe("Twilio SMS", () => {
  const values = {
    accountSid: "AC0123456789abcdef0123456789abcdef",
    authToken: "secret",
    phone: "+966500000000",
    sender: "MGMT",
  };

  test("a notification is one text message of its subject, sent as the account", async () => {
    const down = await posted(twilioChannel, values, sampleDown);
    expect(down.url).toBe(
      "https://api.twilio.com/2010-04-01/Accounts/AC0123456789abcdef0123456789abcdef/Messages.json"
    );
    expect(down.headers).toMatchObject({
      authorization: `Basic ${btoa("AC0123456789abcdef0123456789abcdef:secret")}`,
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(Object.fromEntries(new URLSearchParams(down.body))).toEqual({
      Body: "API is down",
      From: "MGMT",
      To: "+966500000000",
    });
    const up = await posted(twilioChannel, values, recovered);
    expect(new URLSearchParams(up.body).get("Body")).toBe("API is up again");
  });

  test("a Messaging Service's SID goes as one, not as a sender", async () => {
    const sender = "MG0123456789abcdef0123456789abcdef";
    const { body } = await posted(
      twilioChannel,
      { ...values, sender },
      sampleDownOf({ name: "قاعدة" })
    );
    const sent = new URLSearchParams(body);
    expect(sent.get("MessagingServiceSid")).toBe(sender);
    expect(sent.has("From")).toBe(false);
  });

  test("the form refuses a phone without its country code, a user name for the account SID and a sender too long to be an ID", () => {
    const accepts = (name: string, value: string) =>
      twilioDeclaration.fields
        .find((each) => each.name === name)
        ?.value.safeParse(value).success;
    for (const [name, value] of Object.entries(values)) {
      expect(accepts(name, value)).toBe(true);
    }
    expect(accepts("sender", "+15017122661")).toBe(true);
    expect(accepts("phone", "0500000000")).toBe(false);
    expect(accepts("accountSid", "ops@example.com")).toBe(false);
    expect(accepts("sender", "Raaqeb Monitoring")).toBe(false);
  });
});
