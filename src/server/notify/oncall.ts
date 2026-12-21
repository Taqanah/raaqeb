/**
 * The on-call and incident tools and the monitoring tools beside PagerDuty:
 * each is its address, its key and its body for one alert (alert.ts), as its
 * own API page gives them.
 */
import {
  type ChannelValues,
  datadogDeclaration,
  gitlabDeclaration,
  ilertDeclaration,
  incidentioDeclaration,
  jsmDeclaration,
  newrelicDeclaration,
  signl4Declaration,
  splunkDeclaration,
  squadcastDeclaration,
} from "@/shared/schemas/channel.ts";
import { type AlertEvent, alertChannel } from "./alert.ts";
import { clip } from "./text.ts";

const bearer = (token: string | undefined) => ({
  authorization: `Bearer ${token}`,
});

const priorities = { critical: "P1", info: "P5", warning: "P3" } as const;

/** Each link's address under the words that open it, for a tool that shows a table of extra values. */
const linksByWords = (alert: AlertEvent) =>
  Object.fromEntries(alert.links.map(({ url, words }) => [words, url]));

/** The details with each link on a line after them, for a tool with no place of its own for a link. */
const detailsWithLinks = (alert: AlertEvent) =>
  [
    alert.details,
    ...alert.links.map(({ url, words }) => `${words}: ${url}`),
  ].join("\n");

export const incidentioChannel = alertChannel(
  incidentioDeclaration,
  (values, alert) => ({
    body: {
      deduplication_key: alert.key,
      // incident.io reads markdown, where two spaces before a line's end keep the break.
      description: detailsWithLinks(alert).replaceAll("\n", "  \n"),
      metadata: { severity: alert.severity, source: alert.source },
      source_url: alert.links[0]?.url,
      status: alert.action === "resolve" ? "resolved" : "firing",
      title: alert.summary,
    },
    headers: bearer(values.token),
    url: values.url ?? "",
  })
);

export const ilertChannel = alertChannel(ilertDeclaration, (values, alert) => ({
  body: {
    alertKey: alert.key,
    details: alert.details,
    eventType: alert.action === "resolve" ? "RESOLVE" : "ALERT",
    integrationKey: values.integrationKey,
    links: alert.links.map(({ url, words }) => ({ href: url, text: words })),
    priority: alert.severity === "critical" ? "HIGH" : "LOW",
    summary: alert.summary,
  },
  url: "https://api.ilert.com/api/events",
}));

export const signl4Channel = alertChannel(
  signl4Declaration,
  (values, alert) => ({
    body: {
      ...linksByWords(alert),
      message: alert.details,
      title: alert.summary,
      "X-S4-ExternalID": alert.key,
      "X-S4-Status": alert.action === "resolve" ? "resolved" : "new",
    },
    url: values.url ?? "",
  })
);

export const squadcastChannel = alertChannel(
  squadcastDeclaration,
  (values, alert) => ({
    body: {
      description: detailsWithLinks(alert),
      event_id: alert.key,
      message: alert.summary,
      priority: priorities[alert.severity],
      status: alert.action,
    },
    url: values.url ?? "",
  })
);

const jsmAlerts = "https://api.atlassian.com/jsm/ops/integration/v2/alerts";
/** The longest message an alert takes. */
const jsmMessageMax = 130;

export const jsmChannel = alertChannel(jsmDeclaration, (values, alert) => {
  const headers = { authorization: `GenieKey ${values.apiKey}` };
  if (alert.action === "resolve") {
    return {
      body: {
        note: `${alert.summary}\n\n${detailsWithLinks(alert)}`,
        source: "Raaqeb",
      },
      headers,
      url: `${jsmAlerts}/${encodeURIComponent(alert.key)}/close?identifierType=alias`,
    };
  }
  return {
    body: {
      alias: alert.key,
      description: alert.details,
      details: linksByWords(alert),
      message: clip(alert.summary, jsmMessageMax),
      priority: priorities[alert.severity],
      source: "Raaqeb",
    },
    headers,
    url: jsmAlerts,
  };
});

const gitlabSeverities = {
  critical: "critical",
  info: "info",
  warning: "medium",
} as const;

export const gitlabChannel = alertChannel(
  gitlabDeclaration,
  (values, alert) => ({
    body: {
      ...linksByWords(alert),
      description: alert.details,
      // An end time is what resolves the alert.
      [alert.action === "resolve" ? "end_time" : "start_time"]: alert.timestamp,
      fingerprint: alert.key,
      hosts: alert.source,
      monitoring_tool: "Raaqeb",
      severity: gitlabSeverities[alert.severity],
      title: alert.summary,
    },
    headers: bearer(values.authorizationKey),
    url: values.url ?? "",
  }),
  // GitLab answers 400 to an end for an alert it does not hold open.
  { nothingOpen: 400 }
);

/** An alert as one flat record, for the tools that store events. */
const recordOf = (alert: AlertEvent) => ({
  key: alert.key,
  message: detailsWithLinks(alert),
  severity: alert.severity,
  source: alert.source,
  status: alert.action === "resolve" ? "resolved" : "open",
  title: alert.summary,
});

export const splunkChannel = alertChannel(
  splunkDeclaration,
  (values, alert) => ({
    body: {
      event: recordOf(alert),
      source: "raaqeb",
      sourcetype: "_json",
      time: Date.parse(alert.timestamp) / 1000,
    },
    headers: { authorization: `Splunk ${values.token}` },
    url: values.url ?? "",
  }),
  { keepsAlerts: false }
);

const datadogStatuses = {
  critical: "error",
  info: "ok",
  warning: "warn",
} as const;
/** The most characters an event's message and title take. */
const datadogMessageMax = 4000;
const datadogTitleMax = 500;

export const datadogChannel = alertChannel(
  datadogDeclaration,
  (values, alert) => ({
    body: {
      data: {
        attributes: {
          aggregation_key: alert.key,
          attributes: {
            custom: { source: alert.source },
            links: alert.links.map(({ url, words }) => ({
              category: "resource",
              title: words,
              url,
            })),
            // Datadog takes 1 to 5, and reads an alert with none as 5, the lowest.
            priority: priorities[alert.severity].slice(1),
            status: datadogStatuses[alert.severity],
          },
          category: "alert",
          integration_id: "custom-events",
          message: clip(alert.details, datadogMessageMax),
          tags: ["source:raaqeb"],
          timestamp: alert.timestamp,
          title: clip(alert.summary, datadogTitleMax),
        },
        type: "event",
      },
    },
    headers: { "dd-api-key": values.apiKey ?? "" },
    url: `https://event-management-intake.${values.site}/api/v2/events`,
  }),
  { keepsAlerts: false }
);

/** The Event API's host in each region New Relic keeps an account's data in. */
const newrelicHosts: ChannelValues = {
  eu: "insights-collector.eu01.nr-data.net",
  jp: "insights-collector.jp.nr-data.net",
  us: "insights-collector.newrelic.com",
};
/** The longest attribute an event takes. */
const newrelicValueMax = 4096;

export const newrelicChannel = alertChannel(
  newrelicDeclaration,
  (values, alert) => ({
    body: [
      {
        ...recordOf(alert),
        eventType: "RaaqebNotification",
        message: clip(detailsWithLinks(alert), newrelicValueMax),
        timestamp: Date.parse(alert.timestamp),
      },
    ],
    headers: { "api-key": values.licenseKey ?? "" },
    url: `https://${newrelicHosts[values.region ?? "us"]}/v1/accounts/events`,
  }),
  { keepsAlerts: false }
);
