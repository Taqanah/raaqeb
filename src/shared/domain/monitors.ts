/**
 * The monitors list's pure rules: what a
 * monitor's target is, and how the list is searched, filtered and ordered.
 * No I/O; the route hands the repository's list and the search parameters in.
 */
import { parseConnectionString } from "@/shared/domain/mongodb.ts";
import {
  addressEndpoint,
  type DatabaseCheckType,
  databasePorts,
  isReadable,
  type MonitorConfig,
  type MonitorListSearch,
  type MonitorStates,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";

/** `host:port`; an IPv6 host is bracketed so the port reads apart from it, unless a URL already did. */
export function addressOf(host: string, port: number): string {
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

/** The URL, `host:port` or name the check reaches, a database monitor's address, a Docker monitor's container; a heartbeat monitor has none. */
export function targetOf(config: MonitorConfig): string | undefined {
  switch (config.type) {
    case "http":
    case "websocket":
      return config.url;
    case "tcp":
    case "tls":
    case "udp":
    case "grpc":
      return addressOf(config.host, config.port);
    case "dns":
      return config.name;
    case "postgres":
    case "mysql":
    case "redis":
    case "mongodb":
      return config.address;
    case "docker":
      return config.container;
    default:
      return;
  }
}

/** The host a check of the monitor connects to: this one for a Docker monitor's daemon; a DNS monitor's resolver, or nothing when it asks the system's, and nothing for one that connects to nothing. */
export function targetHost(config: MonitorConfig): string | undefined {
  switch (config.type) {
    case "http":
    case "websocket":
      return new URL(config.url).hostname;
    case "tcp":
    case "tls":
    case "udp":
    case "grpc":
      return config.host;
    case "postgres":
    case "mysql":
    case "redis":
    case "mongodb":
      // A MongoDB seed list names several; the first stands for them.
      return config.address === undefined
        ? undefined
        : new URL(`tcp://${config.address.split(",")[0]}`).hostname;
    case "docker":
      return "localhost";
    case "dns":
      return config.resolver && addressEndpoint(config.resolver)?.host;
    default:
      return;
  }
}

/** What a database monitor's list shows of its connection URL: `host:port`, the check type's port when the URL names none, each host of a MongoDB seed list, and a MongoDB SRV name alone; never the user, the password, the database or the options. */
export function connectionAddress(
  type: DatabaseCheckType,
  url: string
): string {
  // A MongoDB seed list names several hosts, and an SRV name no port.
  if (type === "mongodb") {
    const { hosts, srv } = parseConnectionString(url);
    return hosts
      .map((each) => (srv ? each.host : addressOf(each.host, each.port)))
      .join(",");
  }
  const { hostname, port } = new URL(url);
  return `${hostname}:${port || databasePorts[type]}`;
}

/** The list's search rule, which the command palette shares: the query, case-folded, anywhere in the name or the target. */
export function matchesSearch(
  monitor: Pick<StoredMonitor, "name" | "target">,
  query: string,
  locale: string
): boolean {
  const folded = query.toLocaleLowerCase(locale);
  return (
    monitor.name.toLocaleLowerCase(locale).includes(folded) ||
    (monitor.target?.toLocaleLowerCase(locale).includes(folded) ?? false)
  );
}

/** Whether a monitor has the very name, group and tag a filter asks for; an absent one asks for none. */
export function fitsFilter(
  monitor: Pick<StoredMonitor, "group" | "name" | "tags">,
  {
    group = monitor.group,
    name = monitor.name,
    tag,
  }: Partial<Record<"group" | "name" | "tag", string>>
): boolean {
  return (
    monitor.group === group &&
    monitor.name === name &&
    (tag === undefined || monitor.tags.includes(tag))
  );
}

/**
 * Search matches the name and the target, case-folded, anywhere; a group or
 * a tag filter keeps monitors carrying that exact name; what is down comes
 * first, then the rest, each by name under the locale's collation.
 */
export function arrangeMonitors(
  monitors: readonly StoredMonitor[],
  search: MonitorListSearch,
  locale: string,
  states: MonitorStates
): StoredMonitor[] {
  const { q } = search;
  const kept = monitors.filter(
    (monitor) =>
      fitsFilter(monitor, search) &&
      (q === undefined || matchesSearch(monitor, q, locale))
  );
  const collator = new Intl.Collator(locale);
  // A monitor paused, or that cannot be read, keeps its last result, which its row no longer shows.
  const rank = (monitor: StoredMonitor) =>
    isReadable(monitor) && !monitor.paused && states[monitor.id] === "down"
      ? 0
      : 1;
  return kept.toSorted(
    (a, b) => rank(a) - rank(b) || collator.compare(a.name, b.name)
  );
}

/** The group and tag names the filters offer: every one a listed monitor carries, sorted under the locale. */
export function filterOptions(
  monitors: readonly StoredMonitor[],
  locale: string
): { groups: string[]; tags: string[] } {
  const collator = new Intl.Collator(locale);
  const groups = new Set<string>();
  const tags = new Set<string>();
  for (const monitor of monitors) {
    if (monitor.group !== undefined) {
      groups.add(monitor.group);
    }
    for (const tag of monitor.tags) {
      tags.add(tag);
    }
  }
  return {
    groups: [...groups].sort(collator.compare),
    tags: [...tags].sort(collator.compare),
  };
}
