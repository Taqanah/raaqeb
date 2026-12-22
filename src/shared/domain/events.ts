/**
 * Which monitor events notify a monitor's channels (CONTEXT.md "Monitor
 * event"): the ones switched on that can happen for it. Down and
 * recovered can for every monitor; the degraded pair only with a
 * response-time threshold; certificate expiring only for a TLS monitor and
 * for an https monitor with the expiry option on; domain expiring only for an HTTP, TCP or DNS
 * monitor whose host is in a domain, with the domain expiry option on. The
 * form greys what cannot happen, and the scheduler sends nothing for it.
 * No I/O.
 */
import {
  type MonitorEventKind,
  type MonitorFields,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import type { NotificationType } from "@/shared/schemas/notification.ts";
import { registrationHost } from "./registrations.ts";

/** Whether the event can happen for the monitor as configured. */
export function eventApplies(
  kind: MonitorEventKind,
  monitor: Pick<MonitorFields, "config" | "degradedMs">
): boolean {
  switch (kind) {
    case "degraded_started":
    case "degraded_ended":
      return monitor.degradedMs !== undefined;
    case "certificate_expiring": {
      const { config } = monitor;
      return (
        config.type === "tls" ||
        (config.type === "http" &&
          config.tlsExpiryDays !== undefined &&
          config.url.toLowerCase().startsWith("https:"))
      );
    }
    case "domain_expiring":
      return registrationHost(monitor.config) !== undefined;
    default:
      return true;
  }
}

/** Whether the monitor notifies its channels of the event: switched on, and able to happen. */
export function notifies(
  monitor: Pick<MonitorFields, "config" | "degradedMs" | "events">,
  kind: MonitorEventKind
): boolean {
  return monitor.events.includes(kind) && eventApplies(kind, monitor);
}

/** The monitor event a channel chooses the notification by: a reminder repeats down. None for a probe's notice or a test, which every channel takes. */
export function eventOf(type: NotificationType): MonitorEventKind | undefined {
  return type === "monitor.reminder"
    ? "down"
    : monitorEventKinds.find((kind) => type === `monitor.${kind}`);
}
