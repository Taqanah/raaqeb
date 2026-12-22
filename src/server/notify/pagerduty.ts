/** PagerDuty: one Events API v2 event for each case (case.ts) to a service's integration. */
import { pagerdutyDeclaration } from "@/shared/schemas/channel.ts";
import { caseChannel } from "./case.ts";
import { clip } from "./text.ts";

/** The Events API v2 endpoint; PagerDuty forwards a key from its EU service region. */
export const pagerdutyUrl = "https://events.pagerduty.com/v2/enqueue";

/** The longest summary the Events API takes. */
const summaryMax = 1024;

export const pagerdutyChannel = caseChannel(
  pagerdutyDeclaration,
  (values, update) => ({
    body: {
      dedup_key: update.key,
      event_action: update.action,
      payload: {
        custom_details: { details: update.details },
        severity: update.severity,
        source: update.source,
        summary: clip(update.summary, summaryMax),
        timestamp: update.timestamp,
      },
      routing_key: values.routingKey,
      ...(update.links.length === 0
        ? {}
        : {
            links: update.links.map(({ url, words }) => ({
              href: url,
              text: words,
            })),
          }),
    },
    url: pagerdutyUrl,
  })
);
