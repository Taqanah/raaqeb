import { describe, expect, test } from "bun:test";
import { isGap } from "@/shared/domain/uptime.ts";
import type { CheckOutcome } from "@/shared/schemas/check.ts";
import type { HeartbeatConfig } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import {
  defaultGraceFraction,
  evaluateHeartbeat,
  evaluationAt,
  gapLimitMs,
  gapLimitsOf,
  nextExpectedAt,
  scheduleFires,
  windowsOf,
} from "./heartbeat.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
// Wednesday 23 September 2026, 12:00 UTC.
const t0 = Date.UTC(2026, 8, 23, 12);

const everyFive: HeartbeatConfig = {
  schedule: { everyMs: 5 * minute, kind: "every" },
  type: "heartbeat",
};
const cron = (expression: string, graceMs?: number): HeartbeatConfig => ({
  graceMs,
  schedule: { expression, kind: "cron" },
  type: "heartbeat",
});

describe("when a heartbeat is expected", () => {
  test("every N expects one N after the window opened", () => {
    expect(nextExpectedAt(everyFive.schedule, t0, "UTC")).toBe(t0 + 5 * minute);
  });

  test("a cron expression expects one at its next fire time, read in the install time zone", () => {
    // 03:00 in Riyadh (UTC+3) is 00:00 UTC.
    expect(nextExpectedAt(cron("0 3 * * *").schedule, t0, "Asia/Riyadh")).toBe(
      Date.UTC(2026, 8, 24, 0)
    );
    expect(nextExpectedAt(cron("0 3 * * *").schedule, t0, "UTC")).toBe(
      Date.UTC(2026, 8, 24, 3)
    );
  });

  test("a fire time is strictly after the moment asked about, so an evaluation at a fire time looks to the next one", () => {
    const three = Date.UTC(2026, 8, 24, 3);
    expect(nextExpectedAt(cron("0 3 * * *").schedule, three, "UTC")).toBe(
      three + day
    );
  });

  test("a cron expression that never fires, 30 February, expects nothing", () => {
    expect(
      nextExpectedAt(cron("0 0 30 2 *").schedule, t0, "UTC")
    ).toBeUndefined();
    expect(scheduleFires(cron("0 0 30 2 *").schedule, t0, "UTC")).toBe(false);
  });

  test("an expression Bun cannot read never fires and never throws", () => {
    expect(scheduleFires(cron("not cron").schedule, t0, "UTC")).toBe(false);
    expect(
      nextExpectedAt(cron("not cron").schedule, t0, "UTC")
    ).toBeUndefined();
  });

  test("every N and a cron expression that fires do fire", () => {
    expect(scheduleFires(everyFive.schedule, t0, "UTC")).toBe(true);
    expect(scheduleFires(cron("@daily").schedule, t0, "UTC")).toBe(true);
  });
});

describe("when a window is evaluated", () => {
  test("the default grace period is a fifth of the period", () => {
    expect(defaultGraceFraction).toBe(0.2);
    expect(evaluationAt(everyFive, t0, "UTC")).toEqual({
      at: t0 + 5 * minute + minute,
      graceMs: minute,
    });
  });

  test("a monitor's own grace period replaces the default", () => {
    expect(evaluationAt({ ...everyFive, graceMs: 30_000 }, t0, "UTC")).toEqual({
      at: t0 + 5 * minute + 30_000,
      graceMs: 30_000,
    });
  });

  test("a cron schedule's default grace is a fifth of the gap from the expected fire to the one after it", () => {
    // Thursday 24 September 10:00: the next weekday fire is Friday 09:00, and the one after it is Monday 09:00.
    const thursday = Date.UTC(2026, 8, 24, 10);
    const friday = Date.UTC(2026, 8, 25, 9);
    expect(evaluationAt(cron("0 9 * * 1-5"), thursday, "UTC")).toEqual({
      at: friday + (3 * day) / 5,
      graceMs: (3 * day) / 5,
    });
    // From Friday 10:00 the next is Monday 09:00, followed a day later by Tuesday's.
    const monday = Date.UTC(2026, 8, 28, 9);
    expect(evaluationAt(cron("0 9 * * 1-5"), friday + hour, "UTC")).toEqual({
      at: monday + 0.2 * day,
      graceMs: 0.2 * day,
    });
  });

  test("a schedule that never fires is never evaluated", () => {
    expect(evaluationAt(cron("0 0 30 2 *"), t0, "UTC")).toBeUndefined();
  });
});

describe("one window's check", () => {
  const window = {
    graceMs: minute,
    monitorId: "m1",
    now: t0 + 6 * minute,
    since: t0,
  };

  test("a heartbeat after the window opened makes it up, with no response time and one attempt", () => {
    expect(
      evaluateHeartbeat({ ...window, lastArrivedAt: t0 + 4 * minute })
    ).toEqual({
      capture: undefined,
      check: {
        attempts: 1,
        bytes: 0,
        monitorId: "m1",
        reason: reasons.ok,
        responseMs: undefined,
        result: "up",
        startedAt: t0 + 6 * minute,
        statusCode: undefined,
      },
      detail: undefined,
    });
  });

  test("no heartbeat since the window opened makes it down with heartbeat late and the grace period it allowed", () => {
    const late: CheckOutcome = {
      capture: undefined,
      check: {
        attempts: 1,
        bytes: 0,
        monitorId: "m1",
        reason: reasons.heartbeat_late,
        responseMs: undefined,
        result: "down",
        startedAt: t0 + 6 * minute,
        statusCode: undefined,
      },
      detail: {
        assertion: undefined,
        error: undefined,
        monitorId: "m1",
        params: { graceMs: minute, reason: "heartbeat_late" },
        startedAt: t0 + 6 * minute,
      },
    };
    expect(
      evaluateHeartbeat({ ...window, lastArrivedAt: t0 - minute })
    ).toEqual(late);
    expect(evaluateHeartbeat({ ...window, lastArrivedAt: undefined })).toEqual(
      late
    );
  });

  test("a heartbeat at the very moment the window opened counts for it; one at the moment of the evaluation belongs to the next window", () => {
    expect(
      evaluateHeartbeat({ ...window, lastArrivedAt: t0 }).check.result
    ).toBe("up");
    expect(
      evaluateHeartbeat({ ...window, lastArrivedAt: t0 + 6 * minute }).check
        .result
    ).toBe("down");
  });
});

describe("a heartbeat monitor's longest window, which sets its gap limit", () => {
  test("every N: the period plus the grace period", () => {
    expect(windowsOf(everyFive)?.longest).toBe(6 * minute);
    expect(windowsOf({ ...everyFive, graceMs: 30_000 })?.longest).toBe(
      5.5 * minute
    );
  });

  test("a cron expression: its longest gap between fires plus the grace, so a weekday job's weekend is one window", () => {
    expect(windowsOf(cron("0 9 * * 1-5"))?.longest).toBe((3 * day * 6) / 5);
    expect(windowsOf(cron("0 9 * * 1-5", hour))?.longest).toBe(3 * day + hour);
    expect(windowsOf(cron("* * * * *"))?.longest).toBe((minute * 6) / 5);
  });

  test.each([
    ["every minute", "* * * * *", minute],
    [
      "working hours: over the weekend",
      "*/5 9-17 * * 1-5",
      63 * hour + 5 * minute,
    ],
    ["the 31st: over a month without one", "0 0 31 * *", 61 * day],
    ["the first of a month or a Monday: a week", "0 9 1 * 1", 7 * day],
    ["January alone: the other eleven months", "* * * 1 *", 335 * day + minute],
    ["once a year: a leap year", "0 0 1 1 *", 366 * day],
    ["a leap day: four years", "0 0 29 2 *", 1461 * day],
  ])("%s", (_, expression, silence) => {
    expect(windowsOf(cron(expression, 0))?.longest).toBe(silence);
  });

  test("a schedule that never fires has no window", () => {
    expect(windowsOf(cron("0 0 30 2 *"))?.longest).toBeUndefined();
  });
});

describe("the gap limit of observed time", () => {
  const tcp = { host: "example.test", port: 443, type: "tcp" } as const;

  test("is twice the interval, or twice a heartbeat monitor's longest window", () => {
    expect(gapLimitMs({ config: tcp, intervalMs: 5 * minute })).toBe(
      10 * minute
    );
    expect(gapLimitMs({ config: everyFive, intervalMs: minute })).toBe(
      12 * minute
    );
  });

  test.each([
    ["a nightly job over the clock changes of a zone", "30 2 * * *", 2026],
    [
      "Thursdays of eleven months, a week longer some years",
      "0 0 * 1-11 4",
      2000,
    ],
  ])("%s: no two evaluations are further apart", (_, expression, year) => {
    const config = cron(expression, 0);
    const end = Date.UTC(2028, 0, 1);
    let longest = 0;
    let from = Date.UTC(year, 0, 1);
    while (from < end) {
      const { at = end } = evaluationAt(config, from, "Europe/Berlin") ?? {};
      longest = Math.max(longest, at - from);
      from = at;
    }
    const window = windowsOf(config)?.longest ?? 0;
    expect(longest).toBeGreaterThan(window);
    expect(longest).toBeLessThan(gapLimitMs({ config, intervalMs: minute }));
  });

  test("a check just before a run: the silence after it still has twice the shortest window", () => {
    const limits = gapLimitsOf(
      { config: cron("*/5 9-17 * * 1-5"), intervalMs: minute },
      "UTC"
    );
    // Wednesday, ten seconds before the run of 12:05; the shortest window is six minutes.
    const from = t0 + 5 * minute - 10_000;
    expect(
      [12, 12.1].map((minutes) =>
        isGap({ from, to: from + minutes * minute }, limits)
      )
    ).toEqual([false, true]);
  });

  test("a schedule with limits stored from before its edits: they stay as stored, the present one after", () => {
    const pastGapLimits = [{ limitMs: 36 * hour, until: t0 }];
    const config = cron("0 9 * * 1-5", 0);
    expect(
      gapLimitsOf({ config, intervalMs: minute, pastGapLimits }, "UTC").map(
        ({ limitMs }) => limitMs
      )
    ).toEqual([36 * hour, 6 * day]);
  });

  test("a heartbeat schedule that never fires falls back to twice the interval", () => {
    expect(gapLimitMs({ config: cron("0 0 30 2 *"), intervalMs: minute })).toBe(
      2 * minute
    );
  });
});

describe("a window whose latest heartbeat said the job failed", () => {
  const window = {
    graceMs: minute,
    monitorId: "m",
    now: t0 + 5 * minute,
    since: t0,
  };

  test("is down with heartbeat failed, the exit code in the reason and the message as the failure detail's error, and no response time", () => {
    const outcome = evaluateHeartbeat({
      ...window,
      lastArrivedAt: t0 + minute,
      lastFailure: { exitCode: 2, message: "disk full" },
    });
    expect(outcome.check).toMatchObject({
      reason: reasons.heartbeat_failed,
      responseMs: undefined,
      result: "down",
    });
    expect(outcome.detail).toEqual({
      assertion: undefined,
      error: "disk full",
      monitorId: "m",
      params: { exitCode: 2, reason: "heartbeat_failed" },
      startedAt: window.now,
    });
  });

  test("a failure with neither exit code nor message is still down with heartbeat failed", () => {
    const outcome = evaluateHeartbeat({
      ...window,
      lastArrivedAt: t0 + minute,
      lastFailure: { exitCode: undefined, message: undefined },
    });
    expect(outcome.check.reason).toBe(reasons.heartbeat_failed);
    expect(outcome.detail?.error).toBeUndefined();
    expect(outcome.detail?.params).toEqual({ reason: "heartbeat_failed" });
  });

  test("a failure that arrived before the window opened is not this window's: it is late", () => {
    const outcome = evaluateHeartbeat({
      ...window,
      lastArrivedAt: t0 - minute,
      lastFailure: { exitCode: 1, message: "old" },
    });
    expect(outcome.check.reason).toBe(reasons.heartbeat_late);
    expect(outcome.detail?.params).toEqual({
      graceMs: minute,
      reason: "heartbeat_late",
    });
  });

  test("a late window says nothing of a failure an earlier window reported", () => {
    const outcome = evaluateHeartbeat({
      ...window,
      lastArrivedAt: t0 - minute,
      lastFailure: { exitCode: 1, message: "old" },
    });
    expect(outcome.check.reason).toBe(reasons.heartbeat_late);
    expect(outcome.detail?.error).toBeUndefined();
  });

  test("a failure at the very moment the window opened is this window's, one at the moment of the evaluation is the next window's and says nothing here", () => {
    const failure = { exitCode: 1, message: "boom" };
    const opening = evaluateHeartbeat({
      ...window,
      lastArrivedAt: t0,
      lastFailure: failure,
    });
    expect(opening.check.reason).toBe(reasons.heartbeat_failed);
    expect(opening.detail?.error).toBe("boom");
    const evaluation = evaluateHeartbeat({
      ...window,
      lastArrivedAt: window.now,
      lastFailure: failure,
    });
    expect(evaluation.check.reason).toBe(reasons.heartbeat_late);
    expect(evaluation.detail).toBeDefined();
    expect(evaluation.detail?.error).toBeUndefined();
  });

  test("a window with no heartbeat at all is late with no error", () => {
    const outcome = evaluateHeartbeat({ ...window, lastArrivedAt: undefined });
    expect(outcome.check.reason).toBe(reasons.heartbeat_late);
    expect(outcome.detail).toBeDefined();
    expect(outcome.detail?.error).toBeUndefined();
  });
});
