import { describe, expect, test } from "bun:test";
import { downNeeds, goes, type Held, holdOf } from "./announcements.ts";

const free: Held = { covered: false, parentDown: false };
const behind: Held = { covered: false, parentDown: true };
const covered: Held = { covered: true, parentDown: false };

describe("an open outage's down notification", () => {
  test("a down never announced, behind a down parent or inside a window, needs nothing yet", () => {
    expect(downNeeds(false, behind, 10)).toBeUndefined();
    expect(downNeeds(false, covered, 10)).toBeUndefined();
  });

  test("a down whose failed checks are still counted needs nothing yet, and the count is named", () => {
    expect(downNeeds(false, { ...free, counting: true }, 10)).toBeUndefined();
    expect(holdOf({ ...free, counting: true })).toBe("counting");
  });

  test("a down never announced, with nothing holding it and nothing having held it, is sent", () => {
    expect(downNeeds(false, free, 10)).toBe("send");
  });

  test("a down whose parents let go needs a check begun since, and is sent by one", () => {
    expect(downNeeds(false, { ...free, freedAt: 20 }, 19)).toBe("check");
    expect(downNeeds(false, { ...free, freedAt: 20 }, 20)).toBe("send");
  });

  test("a down announced once needs nothing more, whatever holds the monitor later", () => {
    expect(downNeeds(true, free, 10)).toBeUndefined();
    expect(downNeeds(true, { ...free, freedAt: 20 }, 10)).toBeUndefined();
  });
});

describe("the notifications that follow", () => {
  test("a down that was announced gets its recovered notification even behind a down parent", () => {
    expect(goes("recovered", behind, true)).toBe(true);
  });

  test("a down that was never announced gets no recovered notification", () => {
    expect(goes("recovered", free, false)).toBe(false);
  });

  test("a reminder repeats only an announced down, and waits behind a down parent", () => {
    expect(goes("reminder", free, true)).toBe(true);
    expect(goes("reminder", free, false)).toBe(false);
    expect(goes("reminder", behind, true)).toBe(false);
  });

  test("a degraded start and an expiry warning wait behind a down parent", () => {
    expect(goes("degraded_started", behind, true)).toBe(false);
    expect(goes("certificate_expiring", behind, true)).toBe(false);
    expect(goes("domain_expiring", free, false)).toBe(true);
  });

  test("a degraded end goes even behind a down parent, so the alert its start opened is closed", () => {
    expect(goes("degraded_ended", behind, false)).toBe(true);
    expect(goes("degraded_ended", free, false)).toBe(true);
  });

  test("a maintenance window: what tells of a state waits for its end in the queue, and no other is raised", () => {
    for (const kind of [
      "recovered",
      "degraded_started",
      "degraded_ended",
    ] as const) {
      expect(goes(kind, covered, true)).toBe(true);
    }
    for (const kind of [
      "reminder",
      "certificate_expiring",
      "domain_expiring",
    ] as const) {
      expect(goes(kind, covered, true)).toBe(false);
    }
  });
});
