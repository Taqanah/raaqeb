import { describe, expect, test } from "bun:test";
import {
  type ChannelType,
  channelGroups,
  channelTypes,
} from "@/shared/schemas/channel.ts";
import { matchesType, wakesSomeone } from "./types.ts";

describe("a search for a channel type", () => {
  const shown: Readonly<Partial<Record<ChannelType, readonly string[]>>> = {
    rocketchat: ["Rocket.Chat", "Chat"],
    teams: ["Microsoft Teams", "Chat"],
    twilio: ["Twilio SMS", "Phone"],
  };
  const found = (query: string): string[] =>
    channelTypes.filter((type) =>
      matchesType(type, shown[type] ?? [type], query)
    );

  test("the words of a name find the one type that carries them", () => {
    expect(found("teams")).toEqual(["teams"]);
    expect(found("sms")).toEqual(["twilio"]);
    expect(found("splunk")).toEqual(["splunk"]);
  });

  test("spaces, marks and case do not matter", () => {
    expect(found("rocket chat")).toEqual(["rocketchat"]);
    expect(found("MS-Teams")).toEqual(["teams"]);
  });

  test("a name people use for the tool finds it, in either language", () => {
    expect(found("opsgenie")).toEqual(["jsm"]);
    expect(found("push")).toEqual(["ntfy", "pushover", "gotify"]);
    expect(found("ايميل")).toEqual(["email"]);
    expect(found("رساله نصيه")).toEqual(["twilio"]);
    for (const spelling of ["تلجرام", "تليجرام", "تيليغرام"]) {
      expect(found(spelling)).toEqual(["telegram"]);
    }
    expect(found("ويب هوك")).toEqual(["webhook"]);
  });

  test("on-call finds the on-call tools whatever language the group is shown in", () => {
    expect(found("on-call")).toEqual([...channelGroups.oncall]);
  });

  test("a group's name finds its types", () => {
    expect(found("phone")).toContain("twilio");
  });

  test("an empty search keeps every type, and an unknown name finds none", () => {
    expect(found(" ")).toEqual([...channelTypes]);
    expect(found("xmpp")).toEqual([]);
  });
});

test("the types that wake someone: the on-call tools and the phone channels", () => {
  expect(channelTypes.filter(wakesSomeone)).toEqual([
    "pagerduty",
    "incidentio",
    "ilert",
    "signl4",
    "squadcast",
    "jsm",
    "gitlab",
    "ntfy",
    "pushover",
    "gotify",
    "twilio",
  ]);
});
