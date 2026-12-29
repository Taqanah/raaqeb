/**
 * The install `bun run upgrade:check` fills the old version with, as an export file: a monitor of
 * every check type and a channel of every kind, with history. Every monitor is paused, so no check
 * reaches the network. What an old version lacks is named in `without` and left out.
 */
import { z } from "zod";
import { exportInstall } from "@/server/export/export.ts";
import {
  checksEvery,
  day,
  fileOf,
  now as fixtureNow,
  hour,
  type Install,
  linesOf,
  minute,
  sourceInstall,
} from "@/server/export/fixture.ts";
import { sealCredentials } from "@/server/monitors/credentials.ts";
import { sealSecrets } from "@/server/notify/secrets.ts";
import { runSql } from "@/server/storage/fixture.ts";
import { seriesLeadMs } from "@/shared/domain/series.ts";
import type { ChannelType } from "@/shared/schemas/channel.ts";
import type { MonitorConfig } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { shiftTimes } from "./upgrade-check-export.ts";

/** The channels the fixture lacks: its install holds a webhook and an email channel. */
const moreChannels: readonly {
  readonly config: Record<string, string>;
  readonly secrets: Record<string, string>;
  readonly type: ChannelType;
}[] = [
  {
    config: {},
    secrets: { url: "https://hooks.slack.com/services/T0000/B0000/abcdef" },
    type: "slack",
  },
  {
    config: {},
    secrets: { url: "https://discord.com/api/webhooks/123456/abcdef" },
    type: "discord",
  },
  {
    config: { chatId: "-1001234567890" },
    secrets: { botToken: "123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOO-pqrs" },
    type: "telegram",
  },
  {
    config: { server: "https://ntfy.example.test" },
    secrets: { token: "tk_abcdef0123456789", topic: "raaqeb-alerts" },
    type: "ntfy",
  },
  {
    config: {},
    secrets: { token: "abcdef", userKey: "abcdef" },
    type: "pushover",
  },
  {
    config: { server: "https://gotify.example.test" },
    secrets: { token: "abcdef" },
    type: "gotify",
  },
  {
    config: {
      accountSid: `AC${"0".repeat(32)}`,
      phone: "+966500000000",
      sender: "Raaqeb",
    },
    secrets: { authToken: "abcdef" },
    type: "twilio",
  },
  {
    config: {},
    secrets: { routingKey: "R0uT1nGk3yR0uT1nGk3yR0uT1nGk3yAb" },
    type: "pagerduty",
  },
  {
    config: {},
    secrets: {
      token: "abcdef",
      url: "https://api.incident.io/v2/alert_events/http/01ABCDEF",
    },
    type: "incidentio",
  },
  { config: {}, secrets: { integrationKey: "il1api0abcdef" }, type: "ilert" },
  {
    config: {},
    secrets: { url: "https://connect.signl4.com/webhook/abcdef" },
    type: "signl4",
  },
  {
    config: {},
    secrets: { url: "https://api.squadcast.com/v2/incidents/api/abcdef" },
    type: "squadcast",
  },
  { config: {}, secrets: { apiKey: "abcdef" }, type: "jsm" },
  {
    config: {},
    secrets: {
      authorizationKey: "abcdef",
      url: "https://gitlab.example.test/ops/web/alerts/notify/http/abcdef.json",
    },
    type: "gitlab",
  },
  {
    config: {},
    secrets: {
      token: "abcdef",
      url: "https://splunk.example.test:8088/services/collector/event",
    },
    type: "splunk",
  },
  {
    config: { site: "datadoghq.eu" },
    secrets: { apiKey: "abcdef" },
    type: "datadog",
  },
  {
    config: { region: "eu" },
    secrets: { licenseKey: "abcdef" },
    type: "newrelic",
  },
  {
    config: {},
    secrets: {
      url: "https://prod-12.westeurope.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?sig=abcdef",
    },
    type: "teams",
  },
  {
    config: {},
    secrets: {
      url: "https://chat.googleapis.com/v1/spaces/AAAA1234/messages?key=abcdef&token=abcdef",
    },
    type: "googlechat",
  },
  {
    config: {},
    secrets: { url: "https://mattermost.example.test/hooks/abcdef" },
    type: "mattermost",
  },
  {
    config: {},
    secrets: { url: "https://rocketchat.example.test/hooks/abc/def" },
    type: "rocketchat",
  },
  {
    config: {},
    secrets: {
      url: "https://zulip.example.test/api/v1/external/slack_incoming?api_key=abcdef&stream=ops&topic=alerts",
    },
    type: "zulip",
  },
  {
    config: {
      roomId: "!abcdef:example.test",
      server: "https://matrix.example.test",
    },
    secrets: { token: "syt_abcdef" },
    type: "matrix",
  },
  { config: { roomId: "abcdef" }, secrets: { token: "abcdef" }, type: "webex" },
];

/** The monitors the fixture lacks: its install holds an HTTP, a DNS and a heartbeat monitor. A database monitor's connection URL is its credential. */
const moreMonitors: readonly {
  readonly config: MonitorConfig;
  readonly name: string;
  readonly url?: string;
}[] = [
  {
    config: {
      expected: "pong",
      send: "ping",
      type: "websocket",
      url: "wss://live.example.test/socket",
    },
    name: "Live updates",
  },
  {
    config: { host: "db.example.test", port: 5432, type: "tcp" },
    name: "Database port",
  },
  {
    config: {
      host: "mail.example.test",
      port: 587,
      startTls: "smtp",
      tls: true,
      tlsExpiryDays: 21,
      trustAnyIssuer: true,
      type: "tcp",
    },
    name: "Mail certificate",
  },
  {
    config: {
      expected: "\\x24",
      host: "time.example.test",
      port: 123,
      send: `\\x1b${"\\0".repeat(47)}`,
      type: "udp",
    },
    name: "Time server",
  },
  {
    config: {
      host: "api.example.test",
      port: 443,
      service: "shop.v1.Orders",
      tls: true,
      type: "grpc",
    },
    name: "Orders API",
  },
  {
    config: {
      address: "pg.example.test:5432",
      query: "SELECT 1",
      type: "postgres",
    },
    name: "Postgres",
    url: "postgres://raaqeb:pg-secret@pg.example.test:5432/app",
  },
  {
    config: { address: "my.example.test:3306", type: "mysql" },
    name: "MySQL",
    url: "mysql://raaqeb:my-secret@my.example.test:3306/app",
  },
  {
    config: { address: "cache.example.test:6379", type: "redis" },
    name: "Redis",
    url: "redis://:redis-secret@cache.example.test:6379/0",
  },
  {
    config: {
      address: "mongo1.example.test:27017,mongo2.example.test:27017",
      query: '{"dbStats": 1}',
      type: "mongodb",
    },
    name: "MongoDB",
    url: "mongodb://raaqeb:mongo-secret@mongo1.example.test:27017,mongo2.example.test:27017/app?replicaSet=rs0",
  },
  {
    config: {
      container: "raaqeb-web",
      endpoint: "http://docker.example.test:2375",
      type: "docker",
    },
    name: "Web container",
  },
  {
    config: {
      downValues: ["Open"],
      keyPath: "event.monitorID",
      messagePaths: ["event.title"],
      statePath: "action",
      type: "webhook",
      upValues: ["Closed"],
    },
    name: "Log alert",
  },
];

async function addChannels(
  source: Install,
  without: readonly string[]
): Promise<string[]> {
  return await Promise.all(
    moreChannels
      .filter(({ type }) => !without.includes(type))
      .map(async ({ config, secrets, type }) => {
        const channel = await source.storage.channels.create(
          {
            appliesToNew: false,
            config,
            locale: undefined,
            name: `Ops ${type}`,
            type,
          },
          await sealSecrets(source.key, secrets)
        );
        return channel.id;
      })
  );
}

/** Each monitor with a morning of checks, one in ten down, and an outage that ended. */
async function addMonitors(
  source: Install,
  channels: readonly string[],
  without: readonly string[]
): Promise<void> {
  const kept = moreMonitors.filter(
    ({ config }) => !without.includes(config.type)
  );
  for (const [index, { config, name, url }] of kept.entries()) {
    // biome-ignore lint/performance/noAwaitInLoops: one monitor at a time, the order of their creation
    const monitor = await source.storage.monitors.create(
      {
        channels: channels.slice(index % channels.length).slice(0, 2),
        config,
        events: ["down", "recovered"],
        intervalMs: 5 * minute,
        name,
        retries: 1,
        tags: ["prod"],
        timeoutMs: 5000,
      },
      await sealCredentials(source.key, { headers: [], url })
    );
    await checksEvery(
      source.storage,
      monitor.id,
      fixtureNow - 4 * hour,
      fixtureNow,
      10 * minute
    );
    await runSql(
      source.location,
      "INSERT INTO outages (monitor_id, started_at, ended_at, reason, acknowledged_at) VALUES (?, ?, ?, ?, NULL)",
      [
        monitor.id,
        fixtureNow - 3 * hour,
        fixtureNow - 2 * hour,
        reasons.timeout,
      ]
    );
  }
}

const headSchema = z.looseObject({
  configuration: z.looseObject({
    // Version 1 has no series, and an old version may refuse a table it does not know.
    maintenanceSeries: z.array(z.looseObject({})).optional(),
  }),
  exportedAt: z.string(),
});

/**
 * A seed file as of `now`, in which nothing comes due while the check runs: the old image's scheduler
 * works between its import and its export, so whatever it did there would read as the upgrade's doing.
 * Every moment moves by whole days, and each series counts as planned past the week it plans ahead.
 */
export async function settledSeed(
  file: ReadableStream<Uint8Array>,
  now: number
): Promise<Uint8Array<ArrayBuffer>> {
  const lines = await linesOf(file);
  const { exportedAt } = headSchema.parse(lines[0]);
  // Whole days, so a day of history stays one UTC day.
  const age = Math.floor((now - Date.parse(exportedAt)) / day) * day;
  const [first, ...history] = shiftTimes(lines, age);
  const header = headSchema.parse(first);
  for (const series of header.configuration.maintenanceSeries ?? []) {
    series.scheduledUntil = new Date(now + 2 * seriesLeadMs).toISOString();
  }
  return await new Response(
    fileOf([header, ...history].map((line) => JSON.stringify(line)))
  ).bytes();
}

/** The seed as a zstd-compressed export file. */
export async function seedFile(
  now: number,
  without: readonly string[] = []
): Promise<Uint8Array<ArrayBuffer>> {
  const source = await sourceInstall();
  try {
    source.at(fixtureNow - 150 * day);
    await addMonitors(source, await addChannels(source, without), without);
    const { storage } = source;
    source.at(fixtureNow);
    await storage.monitors.pause(
      (await storage.monitors.list()).map((monitor) => monitor.id)
    );
    // Pausing ends the monitor's open outage; the seed keeps the DNS monitor's open.
    await runSql(
      source.location,
      "UPDATE outages SET ended_at = NULL WHERE monitor_id = ?",
      [source.ids.dns]
    );
    const started = await exportInstall(
      storage,
      source.key,
      "full",
      fixtureNow
    );
    if (!started.ok) {
      throw new Error(`the seed could not be exported: ${started.reason}`);
    }
    return await settledSeed(started.body, now);
  } finally {
    await source.cleanup();
  }
}

/** Two monitors of the seed's own kind that are not paused, and the webhook channel both notify: an install whose messages can be made to wait. In the format the seed is in, with no history. */
export async function waitingSeed(
  seed: Uint8Array<ArrayBuffer>,
  names: readonly string[],
  urls: { readonly hook: string; readonly site: (name: string) => string }
): Promise<Uint8Array<ArrayBuffer>> {
  const [first] = await linesOf(new Blob([seed]).stream());
  const header = waitingSchema.parse(first);
  const { channels, monitors, ...others } = header.configuration;
  const [monitor] = monitors.filter(({ checkType }) => checkType === "http");
  const [channel] = channels.filter(({ type }) => type === "webhook");
  if (!(monitor && channel)) {
    throw new Error("the seed holds no HTTP monitor or no webhook channel");
  }
  const configuration = {
    ...Object.fromEntries(Object.keys(others).map((table) => [table, []])),
    channels: [
      {
        ...channel,
        credentials: { ...channel.credentials, url: urls.hook },
      },
    ],
    monitorChannels: names.map((name) => ({
      channelId: channel.id,
      monitorId: name,
    })),
    monitors: names.map((name) => ({
      ...monitor,
      config: {
        ...monitor.config,
        assertions: [{ codes: ["2xx"], kind: "status" }],
        url: urls.site(name),
      },
      credentials: null,
      degradedMs: 500,
      events: ["down", "recovered", "degraded_started", "degraded_ended"],
      groupId: null,
      id: name,
      intervalMs: 20_000,
      name,
      paused: false,
      pausedAt: null,
      retries: 0,
      target: urls.site(name),
    })),
  };
  return await new Response(
    fileOf([JSON.stringify({ ...header, configuration })])
  ).bytes();
}

const waitingSchema = z.looseObject({
  configuration: z.looseObject({
    channels: z.array(
      z.looseObject({
        credentials: z.looseObject({}).nullable(),
        id: z.string(),
        type: z.string(),
      })
    ),
    monitors: z.array(
      z.looseObject({
        checkType: z.string(),
        config: z.looseObject({}),
      })
    ),
  }),
});
