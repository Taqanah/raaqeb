import { expect, test } from "bun:test";
import { type ChannelType, channelTypes } from "@/shared/schemas/channel.ts";
import type { MailMessage } from "./channel.ts";
import {
  recordPosts,
  sampleIncidentUrl,
  sampleMonitor,
  sampleSend,
} from "./fixture.ts";
import { notificationChannels } from "./registry.ts";

test("every channel type sends through its own channel", () => {
  for (const type of channelTypes) {
    expect(notificationChannels[type].declaration.type).toBe(type);
  }
});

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
  gitlab: { authorizationKey: "k", url: "https://gitlab.example.com/x" },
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

/** Everything a down notification in English sent through the type, its escapes read back. */
async function sentThrough(type: ChannelType): Promise<string> {
  const { posts, transport } = recordPosts();
  const mails: MailMessage[] = [];
  await notificationChannels[type].send(
    values[type],
    sampleSend(
      {
        data: {
          incidentUrl: sampleIncidentUrl,
          monitor: { ...sampleMonitor, description: "Restart api" },
          expected: "200",
          observed: "503",
          reason: "unexpected_status",
        },
        timestamp: "2026-09-25T18:49:00.000Z",
        type: "monitor.down",
      },
      "en"
    ),
    {
      ...transport,
      smtp: (_server, message) => {
        mails.push(message);
        return Promise.resolve();
      },
    }
  );
  return decodeURIComponent(
    [
      ...posts.map((each) => each.body.replaceAll("+", " ")),
      ...mails.map((each) => `${each.subject}\n${each.text}`),
    ].join("\n")
  );
}

test("a down notification: every type that writes text carries all its parts", async () => {
  for (const type of channelTypes.filter(
    (each) => each !== "webhook" && each !== "twilio"
  )) {
    // biome-ignore lint/performance/noAwaitInLoops: one type after another, so a failure names its type
    const sent = await sentThrough(type);
    for (const part of [
      "API is down: status 503",
      sampleMonitor.target,
      "Expected: 200",
      "Observed: 503",
      "Restart api",
      sampleMonitor.adminUrl,
      sampleIncidentUrl,
    ]) {
      expect(`${type}: ${sent}`).toContain(part);
    }
  }
});

test("a text message carries the subject alone, since it is billed by its length", async () => {
  expect(await sentThrough("twilio")).toBe(
    "Body=API is down: status 503&From=R&To=+1"
  );
});
