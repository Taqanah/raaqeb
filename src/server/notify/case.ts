/**
 * The case a notification is about (CONTEXT.md "Case"): a trigger opens it, a resolve closes it, and
 * its key is the monitor and the kind of problem. A warning's case stays open until someone resolves
 * it; what tells of a down also resolves the degraded case, since none says the degraded state ended.
 */
import type {
  ChannelDeclaration,
  ChannelValues,
  NotificationLink,
} from "@/shared/schemas/channel.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import {
  jsonHeaders,
  type NotificationChannel,
  StatusError,
} from "./channel.ts";
import { isIntermediate, notificationText, plainText } from "./text.ts";

export type CaseSeverity = "critical" | "info" | "warning";

/** What happens to a case, and what it says in the channel language. */
export interface CaseUpdate {
  readonly action: "resolve" | "trigger";
  /** The sentence and the lines, without the links. */
  readonly details: string;
  readonly key: string;
  readonly links: readonly NotificationLink[];
  readonly severity: CaseSeverity;
  /** The system it is about: the monitor's target, or its name. */
  readonly source: string;
  readonly summary: string;
  readonly timestamp: string;
}

/** What an event does to which case: trigger or resolve the monitor's case of one kind, at this severity. */
const updates: Readonly<
  Record<
    Exclude<
      NotificationPayload["type"],
      | "channel.failing"
      | "channel.recovered"
      | "channel.test"
      | "checks.failing"
      | "checks.recovered"
      | "network.recovered"
      | "probe.reporting"
      | "probe.silent"
    >,
    {
      readonly action: CaseUpdate["action"];
      readonly kind:
        | "certificate"
        | "degraded"
        | "domain"
        | "down"
        | "unreadable";
      readonly severity: CaseSeverity;
    }
  >
> = {
  "monitor.certificate_expiring": {
    action: "trigger",
    kind: "certificate",
    severity: "warning",
  },
  "monitor.domain_expiring": {
    action: "trigger",
    kind: "domain",
    severity: "warning",
  },
  "monitor.degraded_ended": {
    action: "resolve",
    kind: "degraded",
    severity: "info",
  },
  "monitor.degraded_started": {
    action: "trigger",
    kind: "degraded",
    severity: "warning",
  },
  "monitor.down": { action: "trigger", kind: "down", severity: "critical" },
  "monitor.recovered": { action: "resolve", kind: "down", severity: "info" },
  "monitor.reminder": { action: "trigger", kind: "down", severity: "critical" },
  "monitor.readable": {
    action: "resolve",
    kind: "unreadable",
    severity: "info",
  },
  "monitor.unreadable": {
    action: "trigger",
    kind: "unreadable",
    severity: "warning",
  },
};

/** What fails and later works again: a case opens, then closes. */
const turned = (failing: boolean, severity: "critical" | "warning") => ({
  action: failing ? ("trigger" as const) : ("resolve" as const),
  severity: failing ? severity : ("info" as const),
});

/** The case a notification is about: what to do to it, its key, its severity and the system it names. A test opens an info case of its own, which the next test joins. */
function updateOf(
  notification: NotificationPayload
): Pick<CaseUpdate, "action" | "key" | "severity" | "source"> {
  if (notification.type === "channel.test") {
    return {
      action: "trigger",
      key: `raaqeb:${notification.data.channel.id}:test`,
      severity: "info",
      source: "Raaqeb",
    };
  }
  if (
    notification.type === "channel.failing" ||
    notification.type === "channel.recovered"
  ) {
    const { channel } = notification.data;
    return {
      ...turned(notification.type === "channel.failing", "warning"),
      key: `raaqeb:channel:${channel.id}`,
      source: channel.name,
    };
  }
  if (
    notification.type === "checks.failing" ||
    notification.type === "checks.recovered"
  ) {
    return {
      ...turned(notification.type === "checks.failing", "critical"),
      key: "raaqeb:checks",
      source: "Raaqeb",
    };
  }
  if (notification.type === "network.recovered") {
    // Nothing was opened when the network went, so there is nothing to resolve.
    return {
      action: "trigger",
      key: "raaqeb:network",
      severity: "info",
      source: "Raaqeb",
    };
  }
  if (
    notification.type === "probe.silent" ||
    notification.type === "probe.reporting"
  ) {
    const { probe } = notification.data;
    return {
      ...turned(notification.type === "probe.silent", "warning"),
      key: `raaqeb:probe:${probe.id}:${notification.data.outdated ? "outdated" : "silent"}`,
      source: probe.name,
    };
  }
  const { monitor } = notification.data;
  const { action, kind, severity } = updates[notification.type];
  return {
    action,
    // An intermediate's alert is its own: joined to an open one, the later warning of the monitor's own certificate would page nobody.
    key: `raaqeb:${monitor.id}:${isIntermediate(notification) ? "intermediate" : kind}`,
    severity,
    source: monitor.target ?? monitor.name,
  };
}

/** What one tool is sent for a case. */
export interface CaseRequest {
  readonly body: unknown;
  /** Beside the JSON headers: the tool's key. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly url: string;
}

/** How a tool differs from one that keeps cases and accepts a resolve of any. */
export interface CaseOptions {
  /** False for a tool that only records events, which gets one per notification. */
  readonly keepsCases?: boolean;
  /** The status a tool refuses a resolve with when it holds no such case open: nothing is left to do, so the send went. */
  readonly nothingOpen?: number;
}

/** A channel type that posts each notification as a case. */
export function caseChannel(
  declaration: ChannelDeclaration,
  request: (values: ChannelValues, update: CaseUpdate) => CaseRequest,
  { keepsCases = true, nothingOpen }: CaseOptions = {}
): NotificationChannel {
  return {
    declaration,
    generate: {},
    send: async (values, payload, transport) => {
      const { notification } = payload;
      const text = await notificationText(payload);
      const update: CaseUpdate = {
        ...updateOf(notification),
        details: plainText({ ...text, links: [] }).trimEnd(),
        links: text.links.map(({ url, words }) => ({ url, words })),
        summary: text.subject,
        timestamp: notification.timestamp,
      };
      const post = async (event: CaseUpdate) => {
        const { body, headers, url } = request(values, event);
        try {
          await transport.post(url, {
            body: JSON.stringify(body),
            headers: { ...jsonHeaders, ...headers },
          });
        } catch (error) {
          if (
            event.action === "trigger" ||
            !(error instanceof StatusError && error.status === nothingOpen)
          ) {
            throw error;
          }
        }
      };
      await post(update);
      // The trigger goes first, so the page is never held behind the resolve; a failed resolve retries both, which the key makes harmless.
      const speaksOfDown =
        notification.type === "monitor.down" ||
        (notification.type === "monitor.recovered" &&
          notification.data.down !== undefined);
      if (keepsCases && speaksOfDown) {
        await post({
          ...update,
          action: "resolve",
          key: `raaqeb:${notification.data.monitor.id}:degraded`,
        });
      }
    },
  };
}
