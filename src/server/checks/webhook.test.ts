import { describe, expect, test } from "bun:test";
import type { WebhookConfig } from "@/shared/schemas/monitor.ts";
import { readAlertCall } from "./webhook.ts";

const axiom: WebhookConfig = {
  downValues: ["Open"],
  keyPath: "event.monitorID",
  messagePaths: ["event.title", "event.description"],
  statePath: "action",
  type: "webhook",
  upValues: ["Closed"],
};

/** The body Axiom's docs show for a threshold monitor triggering, with a description added. */
const triggered = {
  action: "Open",
  event: {
    body: "Current value of 57347 is above or equal to the threshold value of 0",
    description: "Sign-in mail is failing",
    groupKeys: null,
    groupValues: null,
    matchedEvent: null,
    monitorID: "CabI3w142069etTgd0",
    queryEndTime: "2024-06-28 14:55:57.631364493 +0000 UTC",
    queryStartTime: "2024-06-28 14:45:57.631364493 +0000 UTC",
    timestamp: "2024-06-28 14:55:57 +0000 UTC",
    title: "Axiom Monitor Test Triggered",
    value: 57_347,
  },
};

describe("what a call to an external alert monitor says", () => {
  test("Axiom's open body opens the alert of its monitor ID, with the title and description as the message", () => {
    expect(readAlertCall(axiom, triggered)).toEqual({
      key: "CabI3w142069etTgd0",
      message: "Axiom Monitor Test Triggered: Sign-in mail is failing",
      ok: true,
      state: "open",
    });
  });

  test("a state in another letter case still counts, and an empty message path is left out", () => {
    expect(
      readAlertCall(axiom, {
        action: "CLOSED",
        event: { description: "", monitorID: 7, title: "Resolved" },
      })
    ).toEqual({ key: "7", message: "Resolved", ok: true, state: "closed" });
  });

  test("a monitor with no key path reads Alertmanager's group as its one alert", () => {
    expect(
      readAlertCall(
        {
          downValues: ["firing"],
          messagePaths: [],
          statePath: "status",
          type: "webhook",
          upValues: ["resolved"],
        },
        { alerts: [{ status: "resolved" }], status: "firing", version: "4" }
      )
    ).toEqual({ key: "", message: undefined, ok: true, state: "open" });
  });

  test.each([
    ["a value in neither list", { ...triggered, action: "Acknowledged" }],
    ["no value at the state path", { event: triggered.event }],
    ["an object at the state path", { action: { is: "Open" } }],
    ["no key at the key path", { action: "Open", event: { title: "x" } }],
    [
      "a key longer than a key may be",
      {
        action: "Open",
        event: { monitorID: "k".repeat(513) },
      },
    ],
    ["a body that is no object", "Open"],
  ])("%s is refused with a reason", (_, body) => {
    const call = readAlertCall(axiom, body);
    expect(call.ok).toBe(false);
    expect(call).toHaveProperty("refusal", expect.stringContaining('"'));
  });

  test("a key of the longest length is taken whole", () => {
    const key = "k".repeat(512);
    expect(
      readAlertCall(axiom, { action: "Open", event: { monitorID: key } })
    ).toMatchObject({ key, ok: true });
  });
});
