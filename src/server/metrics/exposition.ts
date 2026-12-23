/**
 * The Prometheus text exposition format, version 0.0.4. Names keep its conventions: the `raaqeb_`
 * prefix, base units (seconds, bytes, ratios) and the unit as a suffix.
 */
import type { CheckResult } from "@/shared/schemas/check.ts";

export const contentType = "text/plain; version=0.0.4; charset=utf-8";

/** What one monitor contributes to a scrape. */
export interface MonitorSample {
  /** When the certificate expires, UTC milliseconds. */
  readonly certificateExpiresAt: number | undefined;
  /** When the latest check started, UTC milliseconds. */
  readonly checkedAt: number | undefined;
  readonly checkType: string;
  readonly group: string;
  readonly monitor: string;
  /** The monitor's id: names are not unique, so it is what keeps two monitors' series apart. */
  readonly monitorId: string;
  readonly paused: boolean;
  /** The latest check's response time. */
  readonly responseMs: number | undefined;
  /** The latest check's result; nothing before the first check. */
  readonly state: CheckResult | undefined;
  /** The share of its observed time over the last `uptimeDays` UTC days, today included, that the monitor was not down, 0 to 1; nothing without observed time. */
  readonly uptime: number | undefined;
}

/** What the install itself contributes; a fact it does not know has no sample. */
export interface InstallSample {
  /** The database's used size, as the size budget counts it. */
  readonly databaseBytes: number;
  /** Each notification channel with how many of its kept sends failed for good. */
  readonly failedByChannel: readonly {
    readonly failed: number;
    readonly id: string;
    readonly name: string;
  }[];
  /** When the last check was recorded, UTC milliseconds. */
  readonly lastRecordedAt: number | undefined;
  /** How late the most overdue check is; nothing before the monitors were read. */
  readonly overdueMs: number | undefined;
  /** How long the oldest notification still waiting to be sent has waited; 0 with none. */
  readonly pendingMs: number;
  readonly residentBytes: number;
}

const backslash = /\\/g;
const quote = /"/g;
const lineBreak = /\n/g;

/** A label value: backslash, double quote and line feed escaped. */
function labelValue(value: string): string {
  return value
    .replace(backslash, "\\\\")
    .replace(quote, '\\"')
    .replace(lineBreak, "\\n");
}

/** The window label of the uptime ratio: the last seven UTC days (`uptimeDays` in `scrape.ts`). */
const uptimeWindow = "7d";

interface Family {
  /** Labels beside the monitor's own. */
  readonly extra?: string;
  readonly help: string;
  readonly name: string;
  /** The sample's value, or nothing for a monitor without the fact. */
  readonly samples: (monitor: MonitorSample) => string | undefined;
}

function labelsOf(monitor: MonitorSample): string {
  return `monitor="${labelValue(monitor.monitor)}",monitor_id="${labelValue(monitor.monitorId)}",group="${labelValue(monitor.group)}",check_type="${labelValue(monitor.checkType)}"`;
}

/** A paused monitor has no state: its latest check is from before it stopped. */
function stateOf(monitor: MonitorSample): CheckResult | undefined {
  return monitor.paused ? undefined : monitor.state;
}

const families: readonly Family[] = [
  {
    help: "Whether the monitor's latest check was up or degraded (1) or down (0). Absent while paused or before the first check.",
    name: "raaqeb_monitor_up",
    samples: (monitor) => {
      const state = stateOf(monitor);
      return state === undefined ? undefined : `${state === "down" ? 0 : 1}`;
    },
  },
  {
    help: "Whether the monitor's latest check succeeded but was slower than its degraded threshold (1) or not (0). Absent while paused or before the first check.",
    name: "raaqeb_monitor_degraded",
    samples: (monitor) => {
      const state = stateOf(monitor);
      return state === undefined
        ? undefined
        : `${state === "degraded" ? 1 : 0}`;
    },
  },
  {
    help: "Whether the monitor is paused (1) or runs its checks (0).",
    name: "raaqeb_monitor_paused",
    samples: (monitor) => (monitor.paused ? "1" : "0"),
  },
  {
    help: "The latest check's response time in seconds. Absent while paused, for a heartbeat monitor, or when the check had none.",
    name: "raaqeb_monitor_response_seconds",
    samples: (monitor) =>
      monitor.paused || monitor.responseMs === undefined
        ? undefined
        : `${monitor.responseMs / 1000}`,
  },
  {
    help: "When the monitor's latest check started, in seconds since the Unix epoch.",
    name: "raaqeb_monitor_last_check_timestamp_seconds",
    samples: (monitor) =>
      monitor.checkedAt === undefined
        ? undefined
        : `${monitor.checkedAt / 1000}`,
  },
  {
    extra: `window="${uptimeWindow}"`,
    help: "The share of the monitor's observed time over the last seven UTC days, today included, that it was not down: maintenance windows and gaps in its checks are left out. Absent without observed time.",
    name: "raaqeb_monitor_uptime_ratio",
    samples: (monitor) =>
      monitor.uptime === undefined ? undefined : `${monitor.uptime}`,
  },
  {
    help: "When the monitor's TLS certificate expires, in seconds since the Unix epoch.",
    name: "raaqeb_certificate_expiry_timestamp_seconds",
    samples: (monitor) =>
      monitor.certificateExpiresAt === undefined
        ? undefined
        : `${monitor.certificateExpiresAt / 1000}`,
  },
];

/** A gauge family as text; nothing without a line. */
function gauge(name: string, help: string, lines: readonly string[]): string[] {
  return lines.length === 0
    ? []
    : [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...lines];
}

/** The gauges about the install itself, as text to follow the monitors'. */
export function installExposition(install: InstallSample): string {
  const one = (name: string, help: string, value: number | undefined) =>
    gauge(name, help, value === undefined ? [] : [`${name} ${value}`]);
  const seconds = (ms: number | undefined) =>
    ms === undefined ? undefined : ms / 1000;
  return `${[
    ...one(
      "raaqeb_last_recorded_check_timestamp_seconds",
      "When the last check of any monitor was recorded, in seconds since the Unix epoch. Absent when none ever was.",
      seconds(install.lastRecordedAt)
    ),
    ...one(
      "raaqeb_most_overdue_check_seconds",
      "How late the check that should have started longest ago is, in seconds; 0 when none is late.",
      seconds(install.overdueMs)
    ),
    ...one(
      "raaqeb_oldest_pending_notification_seconds",
      "How long the oldest notification not yet sent has waited, in seconds; 0 with none waiting.",
      seconds(install.pendingMs)
    ),
    ...gauge(
      "raaqeb_failed_notifications",
      "How many of the channel's kept notifications failed for good: its last 50, and its last 50 about other channels.",
      install.failedByChannel.map(
        ({ failed, id, name }) =>
          `raaqeb_failed_notifications{channel="${labelValue(name)}",channel_id="${labelValue(id)}"} ${failed}`
      )
    ),
    ...one(
      "raaqeb_database_size_bytes",
      "The used size of the database, as the size budget counts it.",
      install.databaseBytes
    ),
    ...one(
      "raaqeb_resident_memory_bytes",
      "The resident memory of the Raaqeb process.",
      install.residentBytes
    ),
  ].join("\n")}\n`;
}

export function exposition(
  version: string,
  monitors: readonly MonitorSample[]
): string {
  const out: string[] = [];
  const labels = monitors.map(labelsOf);
  for (const family of families) {
    const lines = monitors.flatMap((monitor, index) => {
      const value = family.samples(monitor);
      if (value === undefined) {
        return [];
      }
      const own = family.extra
        ? `${labels[index]},${family.extra}`
        : labels[index];
      return [`${family.name}{${own}} ${value}`];
    });
    out.push(...gauge(family.name, family.help, lines));
  }
  out.push(
    "# HELP raaqeb_build_info The running build, as a constant 1 labelled with its version.",
    "# TYPE raaqeb_build_info gauge",
    `raaqeb_build_info{version="${labelValue(version)}"} 1`
  );
  return `${out.join("\n")}\n`;
}
