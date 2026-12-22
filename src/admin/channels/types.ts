/**
 * The channel types as the new-channel form offers them: in their groups, and found by the names
 * people use for a tool.
 */
import { searchable } from "@/admin/shell/searchable.ts";
import {
  type ChannelGroup,
  type ChannelType,
  channelGroups,
} from "@/shared/schemas/channel.ts";

/** What people call a type beside the name the form shows, in either language. */
const otherNames: Readonly<Partial<Record<ChannelType, readonly string[]>>> = {
  discord: ["ديسكورد"],
  email: ["e-mail", "smtp", "gmail", "outlook", "بريد", "إيميل"],
  googlechat: ["gchat", "hangouts", "google workspace"],
  gotify: ["push", "android"],
  jsm: ["opsgenie", "atlassian", "jira service desk"],
  matrix: ["element", "synapse"],
  ntfy: ["push", "android", "iphone"],
  pushover: ["push", "android", "iphone"],
  slack: ["سلاك"],
  splunk: ["http event collector"],
  teams: ["ms teams", "office 365", "تيمز"],
  telegram: ["تيليجرام", "تيليغرام", "تليجرام", "تلجرام", "تلغرام"],
  twilio: ["text message", "رسالة نصية", "رسائل نصية"],
  webex: ["cisco"],
  webhook: ["http", "json", "api", "ويب هوك"],
};

const marks = /[^\p{L}\p{N}]/gu;
/** Without its spaces and marks, so "rocket chat" finds Rocket.Chat. */
const folded = (text: string): string => searchable(text).replace(marks, "");

/** Whether a search finds the type: by the words the form shows of it, its name and its group's, or by what else people call it. */
export function matchesType(
  type: ChannelType,
  shown: readonly string[],
  query: string
): boolean {
  const wanted = folded(query);
  const names = [
    ...shown,
    ...(otherNames[type] ?? []),
    ...(inGroup("oncall", type) ? ["on-call"] : []),
  ];
  return names.some((name) => folded(name).includes(wanted));
}

const inGroup = (group: ChannelGroup, type: ChannelType): boolean =>
  channelGroups[group].some((each) => each === type);

/** Whether a notification on the type wakes someone: an on-call tool or a phone. It starts applied to no new monitor, so waking a person is a choice made for each monitor. */
export const wakesSomeone = (type: ChannelType): boolean =>
  inGroup("oncall", type) || inGroup("phone", type);
