import { describe, expect, test } from "bun:test";
import {
  type ChannelDeclaration,
  datadogDeclaration,
  gitlabDeclaration,
  newrelicDeclaration,
} from "@/shared/schemas/channel.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import { deliver, type NotificationChannel } from "./channel.ts";
import {
  recordPosts,
  sampleDown,
  sampleDownOf,
  sampleMonitor,
  sampleSend,
} from "./fixture.ts";
import {
  datadogChannel,
  gitlabChannel,
  ilertChannel,
  incidentioChannel,
  jsmChannel,
  newrelicChannel,
  signl4Channel,
  splunkChannel,
  squadcastChannel,
} from "./oncall.ts";

const recovered: NotificationPayload = {
  data: { downtimeMs: 12 * 60_000, monitor: sampleMonitor },
  timestamp: "2026-09-25T19:01:00.000Z",
  type: "monitor.recovered",
};
const details =
  "Target: https://api.example.test/health\nTime: Sep 25, 2026, 9:49 PM (GMT+3)";
const link = "https://status.example.test/admin/monitors/0199";
const source = "https://api.example.test/health";

/** What the channel posted for a notification, in order, without the headers every post has. */
async function posted(
  channel: NotificationChannel,
  values: Record<string, string>,
  notification: NotificationPayload
) {
  const { posts, transport } = recordPosts();
  await channel.send(values, sampleSend(notification, "en"), transport);
  return posts.map((post) => {
    const { "content-type": type, "user-agent": _, ...own } = post.headers;
    expect(type).toBe("application/json");
    return { body: JSON.parse(post.body), headers: own, url: post.url };
  });
}

const url = "https://tool.example.test/hook/abc";

describe("a tool that keeps alerts", () => {
  test("incident.io: a down notification fires the alert its recovery resolves, with markdown line breaks", async () => {
    const values = { token: "tok", url };
    const [fired] = await posted(incidentioChannel, values, sampleDown);
    expect(fired).toEqual({
      body: {
        deduplication_key: "raaqeb:0199:down",
        description: `${details}\nOpen the monitor: ${link}`.replaceAll(
          "\n",
          "  \n"
        ),
        metadata: { severity: "critical", source },
        source_url: link,
        status: "firing",
        title: "API is down: timed out",
      },
      headers: { authorization: "Bearer tok" },
      url,
    });
    const [resolved] = await posted(incidentioChannel, values, recovered);
    expect(resolved?.body).toMatchObject({
      deduplication_key: "raaqeb:0199:down",
      status: "resolved",
      title: "API is up again",
    });
  });

  test("ilert: a down notification is a high-priority ALERT its recovery resolves", async () => {
    const values = { integrationKey: "il1api" };
    const [fired] = await posted(ilertChannel, values, sampleDown);
    expect(fired).toEqual({
      body: {
        alertKey: "raaqeb:0199:down",
        details,
        eventType: "ALERT",
        integrationKey: "il1api",
        links: [{ href: link, text: "Open the monitor" }],
        priority: "HIGH",
        summary: "API is down: timed out",
      },
      headers: {},
      url: "https://api.ilert.com/api/events",
    });
    const [resolved] = await posted(ilertChannel, values, recovered);
    expect(resolved?.body).toMatchObject({
      alertKey: "raaqeb:0199:down",
      eventType: "RESOLVE",
      integrationKey: "il1api",
    });
  });

  test("SIGNL4: a down notification is a new alert its recovery resolves by the same external id", async () => {
    const [fired] = await posted(signl4Channel, { url }, sampleDown);
    expect(fired).toEqual({
      body: {
        message: details,
        "Open the monitor": link,
        title: "API is down: timed out",
        "X-S4-ExternalID": "raaqeb:0199:down",
        "X-S4-Status": "new",
      },
      headers: {},
      url,
    });
    const [resolved] = await posted(signl4Channel, { url }, recovered);
    expect(resolved?.body).toMatchObject({
      "X-S4-ExternalID": "raaqeb:0199:down",
      "X-S4-Status": "resolved",
    });
  });

  test("Squadcast: a down notification triggers a P1 incident its recovery resolves", async () => {
    const [fired] = await posted(squadcastChannel, { url }, sampleDown);
    expect(fired).toEqual({
      body: {
        description: `${details}\nOpen the monitor: ${link}`,
        event_id: "raaqeb:0199:down",
        message: "API is down: timed out",
        priority: "P1",
        status: "trigger",
      },
      headers: {},
      url,
    });
    const [resolved] = await posted(squadcastChannel, { url }, recovered);
    expect(resolved?.body).toMatchObject({
      event_id: "raaqeb:0199:down",
      status: "resolve",
    });
  });

  test("Jira Service Management: a down notification creates a P1 alert its recovery closes by alias", async () => {
    const values = { apiKey: "key" };
    const alerts = "https://api.atlassian.com/jsm/ops/integration/v2/alerts";
    const [fired] = await posted(jsmChannel, values, sampleDown);
    expect(fired).toEqual({
      body: {
        alias: "raaqeb:0199:down",
        description: details,
        details: { "Open the monitor": link },
        message: "API is down: timed out",
        priority: "P1",
        source: "Raaqeb",
      },
      headers: { authorization: "GenieKey key" },
      url: alerts,
    });
    const [closed] = await posted(jsmChannel, values, recovered);
    expect(closed?.url).toBe(
      `${alerts}/raaqeb%3A0199%3Adown/close?identifierType=alias`
    );
    expect(closed?.headers).toEqual({ authorization: "GenieKey key" });
    expect(closed?.body.note).toStartWith("API is up again\n\n");
  });

  test("Jira Service Management: a long monitor name is cut to the 130 characters a message takes", async () => {
    const [fired] = await posted(
      jsmChannel,
      { apiKey: "key" },
      sampleDownOf({ name: "x".repeat(300) })
    );
    expect(fired?.body.message).toHaveLength(130);
  });

  test("GitLab: a down notification is a critical alert its recovery ends under the same fingerprint", async () => {
    const values = { authorizationKey: "key", url };
    const [fired] = await posted(gitlabChannel, values, sampleDown);
    expect(fired).toEqual({
      body: {
        description: details,
        fingerprint: "raaqeb:0199:down",
        hosts: source,
        monitoring_tool: "Raaqeb",
        "Open the monitor": link,
        severity: "critical",
        start_time: "2026-09-25T18:49:00.000Z",
        title: "API is down: timed out",
      },
      headers: { authorization: "Bearer key" },
      url,
    });
    const [ended] = await posted(gitlabChannel, values, recovered);
    expect(ended?.body).toMatchObject({
      end_time: "2026-09-25T19:01:00.000Z",
      fingerprint: "raaqeb:0199:down",
    });
  });

  test("GitLab: an outage and its recovery are sent at the first attempt, though GitLab refuses an end with no open alert, while a refused key still fails", async () => {
    // GitLab's own rule: a payload that ends an alert it does not hold open is a 400.
    const open = new Set<string>();
    let key = "key";
    const answer = (...args: ConstructorParameters<typeof Request>) =>
      new Request(...args).json().then((body) => {
        if (key !== "key") {
          return new Response(null, { status: 401 });
        }
        if (body.end_time !== undefined) {
          return new Response(null, {
            status: open.delete(body.fingerprint) ? 200 : 400,
          });
        }
        open.add(body.fingerprint);
        return new Response();
      });
    const send = (notification: NotificationPayload) =>
      deliver(
        gitlabChannel,
        { authorizationKey: key, url },
        sampleSend(notification, "en"),
        {
          fetch: Object.assign(answer, { preconnect: fetch.preconnect }),
          now: () => 0,
        }
      );
    expect(await send(sampleDown)).toEqual({ ok: true });
    expect([...open]).toEqual(["raaqeb:0199:down"]);
    expect(await send(recovered)).toEqual({ ok: true });
    expect([...open]).toEqual([]);
    // Someone resolved it in GitLab first.
    expect(await send(recovered)).toEqual({ ok: true });
    // Only an end may find nothing: a start GitLab refuses is a failure.
    const refused = await deliver(
      gitlabChannel,
      { authorizationKey: key, url },
      sampleSend(sampleDown, "en"),
      {
        fetch: Object.assign(
          () => Promise.resolve(new Response(null, { status: 400 })),
          { preconnect: fetch.preconnect }
        ),
        now: () => 0,
      }
    );
    expect(refused).toMatchObject({ ok: false });
    key = "revoked";
    expect(await send(recovered)).toMatchObject({
      failure: { params: { observed: 401 } },
      ok: false,
    });
  });
});

describe("a tool that stores events", () => {
  test("Splunk: each notification is one HEC event at its own time", async () => {
    const values = { token: "hec", url };
    expect(await posted(splunkChannel, values, sampleDown)).toEqual([
      {
        body: {
          event: {
            key: "raaqeb:0199:down",
            message: `${details}\nOpen the monitor: ${link}`,
            severity: "critical",
            source,
            status: "open",
            title: "API is down: timed out",
          },
          source: "raaqeb",
          sourcetype: "_json",
          time: 1_790_362_140,
        },
        headers: { authorization: "Splunk hec" },
        url,
      },
    ]);
    const [resolved] = await posted(splunkChannel, values, recovered);
    expect(resolved?.body.event).toMatchObject({
      key: "raaqeb:0199:down",
      status: "resolved",
    });
  });

  test("Datadog: each notification is one alert event on the organization's site, error then ok", async () => {
    const values = { apiKey: "dd", site: "datadoghq.eu" };
    expect(await posted(datadogChannel, values, sampleDown)).toEqual([
      {
        body: {
          data: {
            attributes: {
              aggregation_key: "raaqeb:0199:down",
              attributes: {
                custom: { source },
                links: [
                  {
                    category: "resource",
                    title: "Open the monitor",
                    url: link,
                  },
                ],
                priority: "1",
                status: "error",
              },
              category: "alert",
              integration_id: "custom-events",
              message: details,
              tags: ["source:raaqeb"],
              timestamp: "2026-09-25T18:49:00.000Z",
              title: "API is down: timed out",
            },
            type: "event",
          },
        },
        headers: { "dd-api-key": "dd" },
        url: "https://event-management-intake.datadoghq.eu/api/v2/events",
      },
    ]);
    const [resolved] = await posted(datadogChannel, values, recovered);
    expect(resolved?.body.data.attributes).toMatchObject({
      aggregation_key: "raaqeb:0199:down",
      attributes: { status: "ok" },
    });
  });

  test("New Relic: each notification is one custom event, sent to the account's region", async () => {
    const values = { licenseKey: "nr", region: "eu" };
    expect(await posted(newrelicChannel, values, sampleDown)).toEqual([
      {
        body: [
          {
            eventType: "RaaqebNotification",
            key: "raaqeb:0199:down",
            message: `${details}\nOpen the monitor: ${link}`,
            severity: "critical",
            source,
            status: "open",
            timestamp: 1_790_362_140_000,
            title: "API is down: timed out",
          },
        ],
        headers: { "api-key": "nr" },
        url: "https://insights-collector.eu01.nr-data.net/v1/accounts/events",
      },
    ]);
    const [resolved] = await posted(newrelicChannel, values, recovered);
    expect(resolved?.body[0].status).toBe("resolved");
  });
});

describe("what the form refuses", () => {
  const accepts = (
    declaration: ChannelDeclaration,
    name: string,
    value: string
  ) => {
    const field = declaration.fields.find((each) => each.name === name);
    if (!field) {
      throw new Error(`${declaration.type} declares no ${name}`);
    }
    return field.value.safeParse(value).success;
  };

  test("a Datadog site is its site parameter, so the key goes to no other host", () => {
    for (const site of ["datadoghq.com", "us5.datadoghq.com", "ddog-gov.com"]) {
      expect(accepts(datadogDeclaration, "site", site)).toBe(true);
    }
    for (const site of [
      "app.datadoghq.com",
      "https://datadoghq.com",
      "datadoghq.com.evil.example",
      "evil.example/datadoghq.com",
    ]) {
      expect(accepts(datadogDeclaration, "site", site)).toBe(false);
    }
  });

  test("a key with a space, a line break or a letter a header cannot carry is refused", () => {
    expect(accepts(gitlabDeclaration, "authorizationKey", "aB3-_=")).toBe(true);
    for (const key of ["", "two words", "line\nbreak", "مفتاح"]) {
      expect(accepts(gitlabDeclaration, "authorizationKey", key)).toBe(false);
    }
  });

  test("a New Relic region is one of the three it names", () => {
    expect(accepts(newrelicDeclaration, "region", "jp")).toBe(true);
    expect(accepts(newrelicDeclaration, "region", "evil.example")).toBe(false);
  });
});
