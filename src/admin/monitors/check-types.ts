/**
 * The check types as the form offers them: in their groups, and found by the names engineers use
 * for what they watch.
 */
import { searchable } from "@/admin/shell/searchable.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import type { CheckType } from "@/shared/schemas/monitor.ts";

export const checkTypeGroups = {
  web: ["http", "websocket", "grpc"],
  network: ["tcp", "udp", "dns"],
  data: ["postgres", "mysql", "redis", "mongodb", "docker"],
  called: ["heartbeat", "webhook"],
} as const satisfies Record<string, readonly CheckType[]>;
export type CheckTypeGroup = keyof typeof checkTypeGroups;

/** What a check of each type says of its target, under its name in the list. */
export const checkTypeLeads: Readonly<Record<CheckType, MessageId>> = {
  dns: "monitor_type_dns_lead",
  docker: "monitor_type_docker_lead",
  grpc: "monitor_type_grpc_lead",
  heartbeat: "monitor_type_heartbeat_lead",
  http: "monitor_type_http_lead",
  mongodb: "monitor_type_database_lead",
  mysql: "monitor_type_database_lead",
  postgres: "monitor_type_database_lead",
  redis: "monitor_type_database_lead",
  tcp: "monitor_type_tcp_lead",
  udp: "monitor_type_udp_lead",
  webhook: "monitor_type_webhook_lead",
  websocket: "monitor_type_websocket_lead",
};

/** What people call a type beside the name the form shows, in either language. */
const otherNames: Readonly<Record<CheckType, readonly string[]>> = {
  dns: ["domain", "nameserver", "نطاق"],
  docker: ["container", "podman", "compose", "حاوية", "دوكر"],
  grpc: ["protobuf"],
  heartbeat: ["cron", "job", "backup", "push", "مهمة", "نسخ احتياطي"],
  http: ["https", "url", "website", "api", "rest", "رابط", "موقع", "ويب"],
  mongodb: ["mongo", "database", "قاعدة بيانات"],
  mysql: ["mariadb", "database", "sql", "قاعدة بيانات"],
  postgres: ["postgresql", "database", "sql", "قاعدة بيانات"],
  redis: ["valkey", "cache", "database", "قاعدة بيانات"],
  tcp: [
    "port",
    "host",
    "server",
    "ping",
    "smtp",
    "ssh",
    "منفذ",
    "خادم",
    "ssl",
    "certificate",
    "expiry",
    "شهادة",
  ],
  udp: ["port", "ntp", "syslog", "منفذ"],
  webhook: [
    "webhook",
    "alertmanager",
    "axiom",
    "grafana",
    "prometheus",
    "ويب هوك",
  ],
  websocket: ["ws", "wss", "socket"],
};

/** Whether a search finds the type: by the words the form shows of it, or by what else people call it. */
export function matchesCheckType(
  type: CheckType,
  shown: readonly string[],
  query: string
): boolean {
  const wanted = searchable(query).trim();
  return [...shown, ...otherNames[type]].some((name) =>
    searchable(name).includes(wanted)
  );
}
