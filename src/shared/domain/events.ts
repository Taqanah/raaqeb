/**
 * Which monitor events notify a monitor's channels: the ones switched on that can happen for it.
 * The form greys the others, and the scheduler sends nothing for them.
 */
import {
  type MonitorEventKind,
  type MonitorFields,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import type { NotificationType } from "@/shared/schemas/notification.ts";
import { expiryDaysOf } from "./certificates.ts";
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
    case "certificate_expiring":
      return expiryDaysOf(monitor.config) !== undefined;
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

/** What a notification tells of a monitor's state, which has one that waits at most for each channel: an outage, its reminder and its end. None for any other, which waits in its own right. */
export const topicOf = (type: string): "down" | undefined =>
  type === "monitor.down" ||
  type === "monitor.reminder" ||
  type === "monitor.recovered"
    ? "down"
    : undefined;
