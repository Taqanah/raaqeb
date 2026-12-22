/**
 * The on-call and incident tools and the monitoring tools beside PagerDuty:
 * each is its address, its key and its body for one case (case.ts), as its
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
import { type CaseUpdate, caseChannel } from "./case.ts";
import { clip } from "./text.ts";

const bearer = (token: string | undefined) => ({
  authorization: `Bearer ${token}`,
});

const priorities = { critical: "P1", info: "P5", warning: "P3" } as const;

/** Each link's address under the words that open it, for a tool that shows a table of extra values. */
const linksByWords = (update: CaseUpdate) =>
  Object.fromEntries(update.links.map(({ url, words }) => [words, url]));

/** The details with each link on a line after them, for a tool with no place of its own for a link. */
const detailsWithLinks = (update: CaseUpdate) =>
  [
    update.details,
    ...update.links.map(({ url, words }) => `${words}: ${url}`),
  ].join("\n");

export const incidentioChannel = caseChannel(
  incidentioDeclaration,
  (values, update) => ({
    body: {
      deduplication_key: update.key,
      // incident.io reads markdown, where two spaces before a line's end keep the break.
      description: detailsWithLinks(update).replaceAll("\n", "  \n"),
      metadata: { severity: update.severity, source: update.source },
      source_url: update.links[0]?.url,
      status: update.action === "resolve" ? "resolved" : "firing",
      title: update.summary,
    },
    headers: bearer(values.token),
    url: values.url ?? "",
  })
);

export const ilertChannel = caseChannel(ilertDeclaration, (values, update) => ({
  body: {
    alertKey: update.key,
    details: update.details,
    eventType: update.action === "resolve" ? "RESOLVE" : "ALERT",
    integrationKey: values.integrationKey,
    links: update.links.map(({ url, words }) => ({ href: url, text: words })),
    priority: update.severity === "critical" ? "HIGH" : "LOW",
    summary: update.summary,
  },
  url: "https://api.ilert.com/api/events",
}));

export const signl4Channel = caseChannel(
  signl4Declaration,
  (values, update) => ({
    body: {
      ...linksByWords(update),
      message: update.details,
      title: update.summary,
      "X-S4-ExternalID": update.key,
      "X-S4-Status": update.action === "resolve" ? "resolved" : "new",
    },
    url: values.url ?? "",
  })
);

export const squadcastChannel = caseChannel(
  squadcastDeclaration,
  (values, update) => ({
    body: {
      description: detailsWithLinks(update),
      event_id: update.key,
      message: update.summary,
      priority: priorities[update.severity],
      status: update.action,
    },
    url: values.url ?? "",
  })
);

const jsmAlerts = "https://api.atlassian.com/jsm/ops/integration/v2/alerts";
/** The longest message an alert takes. */
const jsmMessageMax = 130;

export const jsmChannel = caseChannel(jsmDeclaration, (values, update) => {
  const headers = { authorization: `GenieKey ${values.apiKey}` };
  if (update.action === "resolve") {
    return {
      body: {
        note: `${update.summary}\n\n${detailsWithLinks(update)}`,
        source: "Raaqeb",
      },
      headers,
      url: `${jsmAlerts}/${encodeURIComponent(update.key)}/close?identifierType=alias`,
    };
  }
  return {
    body: {
      alias: update.key,
      description: update.details,
      details: linksByWords(update),
      message: clip(update.summary, jsmMessageMax),
      priority: priorities[update.severity],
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

export const gitlabChannel = caseChannel(
  gitlabDeclaration,
  (values, update) => ({
    body: {
      ...linksByWords(update),
      description: update.details,
      // An end time is what resolves the alert.
      [update.action === "resolve" ? "end_time" : "start_time"]:
        update.timestamp,
      fingerprint: update.key,
      hosts: update.source,
      monitoring_tool: "Raaqeb",
      severity: gitlabSeverities[update.severity],
      title: update.summary,
    },
    headers: bearer(values.authorizationKey),
    url: values.url ?? "",
  }),
  // GitLab answers 400 to an end for an alert it does not hold open.
  { nothingOpen: 400 }
);

/** A case as one flat record, for the tools that store events. */
const recordOf = (update: CaseUpdate) => ({
  key: update.key,
  message: detailsWithLinks(update),
  severity: update.severity,
  source: update.source,
  status: update.action === "resolve" ? "resolved" : "open",
  title: update.summary,
});

export const splunkChannel = caseChannel(
  splunkDeclaration,
  (values, update) => ({
    body: {
      event: recordOf(update),
      source: "raaqeb",
      sourcetype: "_json",
      time: Date.parse(update.timestamp) / 1000,
    },
    headers: { authorization: `Splunk ${values.token}` },
    url: values.url ?? "",
  }),
  { keepsCases: false }
);

const datadogStatuses = {
  critical: "error",
  info: "ok",
  warning: "warn",
} as const;
/** The most characters an event's message and title take. */
const datadogMessageMax = 4000;
const datadogTitleMax = 500;

export const datadogChannel = caseChannel(
  datadogDeclaration,
  (values, update) => ({
    body: {
      data: {
        attributes: {
          aggregation_key: update.key,
          attributes: {
            custom: { source: update.source },
            links: update.links.map(({ url, words }) => ({
              category: "resource",
              title: words,
              url,
            })),
            // Datadog takes 1 to 5, and reads an alert with none as 5, the lowest.
            priority: priorities[update.severity].slice(1),
            status: datadogStatuses[update.severity],
          },
          category: "alert",
          integration_id: "custom-events",
          message: clip(update.details, datadogMessageMax),
          tags: ["source:raaqeb"],
          timestamp: update.timestamp,
          title: clip(update.summary, datadogTitleMax),
        },
        type: "event",
      },
    },
    headers: { "dd-api-key": values.apiKey ?? "" },
    url: `https://event-management-intake.${values.site}/api/v2/events`,
  }),
  { keepsCases: false }
);

/** The Event API's host in each region New Relic keeps an account's data in. */
const newrelicHosts: ChannelValues = {
  eu: "insights-collector.eu01.nr-data.net",
  jp: "insights-collector.jp.nr-data.net",
  us: "insights-collector.newrelic.com",
};
/** The longest attribute an event takes. */
const newrelicValueMax = 4096;

export const newrelicChannel = caseChannel(
  newrelicDeclaration,
  (values, update) => ({
    body: [
      {
        ...recordOf(update),
        eventType: "RaaqebNotification",
        message: clip(detailsWithLinks(update), newrelicValueMax),
        timestamp: Date.parse(update.timestamp),
      },
    ],
    headers: { "api-key": values.licenseKey ?? "" },
    url: `https://${newrelicHosts[values.region ?? "us"]}/v1/accounts/events`,
  }),
  { keepsCases: false }
);
