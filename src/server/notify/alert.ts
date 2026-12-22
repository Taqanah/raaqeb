/**
 * The alert a notification is about, for the on-call and monitoring tools: a
 * trigger opens it, a resolve closes it, and its key is the monitor and the
 * kind of problem. So a reminder joins the open alert, the next outage opens a
 * new one once this one is resolved, and a certificate or domain warning stays
 * open until someone resolves it, since no notification says the certificate
 * or the domain was renewed. A monitor that goes from degraded to down sends
 * no degraded-ended notification, so its down notification also resolves the
 * degraded alert; resolving a closed alert does nothing. Each tool adds only
 * its address, its headers and its body.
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
import { notificationText, plainText } from "./text.ts";

export type AlertSeverity = "critical" | "info" | "warning";

/** What happens to an alert, and what it says in the channel language. */
export interface AlertEvent {
  readonly action: "resolve" | "trigger";
  /** The sentence and the lines, without the links. */
  readonly details: string;
  readonly key: string;
  readonly links: readonly NotificationLink[];
  readonly severity: AlertSeverity;
  /** The system it is about: the monitor's target, or its name. */
  readonly source: string;
  readonly summary: string;
  readonly timestamp: string;
}

/** What an event does to which alert: trigger or resolve the monitor's alert of one kind, at this severity. */
const alerts: Readonly<
  Record<
    Exclude<
      NotificationPayload["type"],
      | "channel.test"
      | "checks.failing"
      | "checks.recovered"
      | "network.recovered"
      | "probe.reporting"
      | "probe.silent"
    >,
    {
      readonly action: AlertEvent["action"];
      readonly kind:
        | "certificate"
        | "degraded"
        | "domain"
        | "down"
        | "unreadable";
      readonly severity: AlertSeverity;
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

/** The alert a notification is about: what to do to it, its key, its severity and the system it names. A test opens an info alert of its own, which the next test joins. */
function alertOf(
  notification: NotificationPayload
): Pick<AlertEvent, "action" | "key" | "severity" | "source"> {
  if (notification.type === "channel.test") {
    return {
      action: "trigger",
      key: `raaqeb:${notification.data.channel.id}:test`,
      severity: "info",
      source: "Raaqeb",
    };
  }
  if (
    notification.type === "checks.failing" ||
    notification.type === "checks.recovered"
  ) {
    const failing = notification.type === "checks.failing";
    return {
      action: failing ? "trigger" : "resolve",
      key: "raaqeb:checks",
      severity: failing ? "critical" : "info",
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
      action: notification.type === "probe.silent" ? "trigger" : "resolve",
      key: `raaqeb:probe:${probe.id}:${notification.data.outdated ? "outdated" : "silent"}`,
      severity: notification.type === "probe.silent" ? "warning" : "info",
      source: probe.name,
    };
  }
  const { monitor } = notification.data;
  const { action, kind, severity } = alerts[notification.type];
  return {
    action,
    key: `raaqeb:${monitor.id}:${kind}`,
    severity,
    source: monitor.target ?? monitor.name,
  };
}

/** What one tool is sent for an alert. */
export interface AlertRequest {
  readonly body: unknown;
  /** Beside the JSON headers: the tool's key. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly url: string;
}

/** How a tool differs from one that keeps alerts and accepts a resolve of any. */
export interface AlertOptions {
  /** False for a tool that only records events, which gets one per notification. */
  readonly keepsAlerts?: boolean;
  /** The status a tool refuses a resolve with when it holds no such alert open: nothing is left to do, so the send went. */
  readonly nothingOpen?: number;
}

/** A channel type that posts each notification as an alert. */
export function alertChannel(
  declaration: ChannelDeclaration,
  request: (values: ChannelValues, alert: AlertEvent) => AlertRequest,
  { keepsAlerts = true, nothingOpen }: AlertOptions = {}
): NotificationChannel {
  return {
    declaration,
    generate: {},
    send: async (values, payload, transport) => {
      const { notification } = payload;
      const text = await notificationText(payload);
      const alert: AlertEvent = {
        ...alertOf(notification),
        details: plainText({ ...text, links: [] }).trimEnd(),
        links: text.links.map(({ url, words }) => ({ url, words })),
        summary: text.subject,
        timestamp: notification.timestamp,
      };
      const post = async (event: AlertEvent) => {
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
      await post(alert);
      // The trigger goes first, so the page is never held behind the resolve; a failed resolve retries both, which the key makes harmless.
      if (keepsAlerts && notification.type === "monitor.down") {
        await post({
          ...alert,
          action: "resolve",
          key: `raaqeb:${notification.data.monitor.id}:degraded`,
        });
      }
    },
  };
}
