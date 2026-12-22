/**
 * Raaqeb's own website: where a status page's "Powered by
 * Raaqeb" leads and where the website lives. One place, so the domain is
 * written once for the product and the website.
 */
import type { Locale } from "@/shared/i18n/locale.ts";
import type { ChannelType } from "@/shared/schemas/channel.ts";
import type { CheckType } from "@/shared/schemas/monitor.ts";

/** The website's origin. */
export const website = "https://raaqeb.dev";

/** A docs page of the website in `locale` (`operate/commands`), or with none their first page: Arabic under /docs, English under /en/docs. */
export function websiteDocs(locale: Locale, page?: string): string {
  return `${website}${locale === "ar" ? "" : `/${locale}`}/docs${page ? `/${page}` : ""}`;
}

/** The website's home page in `locale`: Arabic at the bare path, English under /en. */
export function websiteHome(locale: Locale): string {
  return locale === "ar" ? `${website}/` : `${website}/${locale}`;
}

/** The docs page of each check type; the databases share one. */
export const checkTypeDocs: Readonly<Record<CheckType, string>> = {
  dns: "monitors/dns",
  docker: "monitors/docker",
  grpc: "monitors/grpc",
  heartbeat: "monitors/heartbeat",
  http: "monitors/http",
  mongodb: "monitors/database",
  mysql: "monitors/database",
  postgres: "monitors/database",
  redis: "monitors/database",
  tcp: "monitors/tcp",
  tls: "monitors/tls",
  udp: "monitors/udp",
  webhook: "monitors/external-alert",
  websocket: "monitors/websocket",
};

/** The docs page of each channel type; tools used alike share one. */
export const channelTypeDocs: Readonly<Record<ChannelType, string>> = {
  datadog: "notifications/on-call-tools",
  discord: "notifications/discord",
  email: "notifications/email",
  gitlab: "notifications/on-call-tools",
  googlechat: "notifications/googlechat",
  gotify: "notifications/phones",
  ilert: "notifications/on-call-tools",
  incidentio: "notifications/on-call-tools",
  jsm: "notifications/on-call-tools",
  matrix: "notifications/team-chats",
  mattermost: "notifications/team-chats",
  newrelic: "notifications/on-call-tools",
  ntfy: "notifications/ntfy",
  pagerduty: "notifications/pagerduty",
  pushover: "notifications/phones",
  rocketchat: "notifications/team-chats",
  signl4: "notifications/on-call-tools",
  slack: "notifications/slack",
  splunk: "notifications/on-call-tools",
  squadcast: "notifications/on-call-tools",
  teams: "notifications/teams",
  telegram: "notifications/telegram",
  twilio: "notifications/phones",
  webex: "notifications/team-chats",
  webhook: "notifications/webhook",
  zulip: "notifications/team-chats",
};
