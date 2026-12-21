/** PagerDuty: one Events API v2 event for each alert (alert.ts) to a service's integration. */
import { pagerdutyDeclaration } from "@/shared/schemas/channel.ts";
import { alertChannel } from "./alert.ts";
import { clip } from "./text.ts";

/** The Events API v2 endpoint; PagerDuty forwards a key from its EU service region. */
export const pagerdutyUrl = "https://events.pagerduty.com/v2/enqueue";

/** The longest summary the Events API takes. */
const summaryMax = 1024;

export const pagerdutyChannel = alertChannel(
  pagerdutyDeclaration,
  (values, alert) => ({
    body: {
      dedup_key: alert.key,
      event_action: alert.action,
      payload: {
        custom_details: { details: alert.details },
        severity: alert.severity,
        source: alert.source,
        summary: clip(alert.summary, summaryMax),
        timestamp: alert.timestamp,
      },
      routing_key: values.routingKey,
      ...(alert.links.length === 0
        ? {}
        : {
            links: alert.links.map(({ url, words }) => ({
              href: url,
              text: words,
            })),
          }),
    },
    url: pagerdutyUrl,
  })
);
