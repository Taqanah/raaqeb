import { afterEach, describe, expect, test } from "bun:test";
import { chartGeometry } from "@/admin/monitors/chart.ts";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { evaluationAt } from "@/server/checks/heartbeat.ts";
import { readMonitorDetail } from "@/server/monitors/detail.ts";
import { editMonitor } from "@/server/monitors/monitors.ts";
import {
  day,
  hour,
  minute,
  must,
  type PagesScratch,
  scratchPages,
  site,
} from "@/server/pages/fixture.ts";
import { sealClosedDays } from "@/server/scheduler/sealing.ts";
import { timeZone } from "@/server/settings/clock.ts";
import type { Span } from "@/shared/domain/uptime.ts";
import type { ChartRange } from "@/shared/schemas/detail.ts";
import { isReadable } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";

const key = await scratchInstallKey();
const monday = Date.UTC(2026, 11, 7);
/** Raaqeb is stopped from Tuesday to Thursday of the second week, at 10:00. */
const stop = { from: monday + 8 * day, to: monday + 10 * day };
const stopped = { from: stop.from + 10 * hour, to: stop.to + 10 * hour };

let scratch: PagesScratch | undefined;

afterEach(async () => {
  await scratch?.cleanup();
  scratch = undefined;
});

const job = (expression: string) => ({
  ...site,
  config: {
    schedule: { expression, kind: "cron" as const },
    type: "heartbeat" as const,
  },
});

interface Played {
  readonly expression: string;
  readonly from?: number;
  readonly stops?: readonly Span[];
  readonly to: number;
  readonly zone?: string;
}

/** A job that called for each run, with the checks its windows leave from `from` to `to`; one that ends while Raaqeb is stopped is judged a minute after the start. */
async function played({
  expression,
  from = monday,
  stops = [stopped],
  to,
  zone = "UTC",
}: Played) {
  scratch = await scratchPages(from);
  const { storage } = scratch;
  await storage.settings.set(timeZone, zone);
  const input = job(expression);
  const { id } = await storage.monitors.create(input);
  const times: number[] = [];
  for (let at = from; at < to; ) {
    const next = evaluationAt(input.config, at, zone)?.at ?? to;
    const off = stops.find((each) => next >= each.from && next < each.to);
    at = off ? off.to + minute : next;
    times.push(at);
  }
  await storage.transfer.writeChecks(
    times
      .filter((at) => at < to)
      .map((startedAt) => ({
        attempts: 1,
        bytes: 0,
        monitorId: id,
        reason: reasons.ok,
        responseMs: 120,
        result: "up",
        startedAt,
        statusCode: undefined,
      }))
  );
  return { ...scratch, id };
}

type Job = Awaited<ReturnType<typeof played>>;

async function detailOf(
  { id, storage }: Job,
  now: number,
  range: ChartRange = "24h"
) {
  const read = await readMonitorDetail(storage, id, {
    now,
    range,
    requestOrigin: undefined,
  });
  must(read);
  return read.detail;
}

/** The hours observed of each of these days, by the day bar. */
async function hoursOf(at: Job, now: number, days: readonly number[]) {
  const { days: bar } = await detailOf(at, now);
  return days.map((each) => {
    const date = new Date(each).toISOString().slice(0, 10);
    return (bar.find((cell) => cell.date === date)?.observedMs ?? 0) / hour;
  });
}

const seal = ({ id, storage }: Job, now: number) =>
  storage.monitors.find(id).then((monitor) =>
    sealClosedDays(storage, {
      cutoff: now - (now % day),
      isStopped: () => false,
      monitors: monitor && isReadable(monitor) ? [monitor] : [],
      now,
      timeZone: "UTC",
    })
  );

const weekend = [monday + 5 * day, monday + 6 * day];
const wednesday = monday + 9 * day;

describe("a cron job's silences, each judged by the runs due in it", () => {
  test.each(["* * * * *", "* * * * 1-5", "*/15 * * * 1-5", "*/5 9-17 * * 1-5"])(
    "%s, Raaqeb stopped from Tuesday to Thursday: no data",
    async (expression) => {
      const now = stopped.to + 20 * minute;
      const at = await played({ expression, to: now });
      expect(await hoursOf(at, now, [...weekend, wednesday])).toEqual([
        24, 24, 0,
      ]);
      await seal(at, now);
      // A day without a check is never sealed: Sunday's cell is empty then, whatever its limit.
      expect(await hoursOf(at, now, [monday + 5 * day, wednesday])).toEqual([
        24, 0,
      ]);
      const { uptime } = await detailOf(at, now);
      // From the check a minute after the start.
      expect(uptime.find((each) => each.window === "24h")?.observedMs).toBe(
        19 * minute
      );
    }
  );

  test("a job of the last days of a month: the weeks between are observed, a stop in its days is not", async () => {
    const from = Date.UTC(2026, 9, 25);
    const now = Date.UTC(2026, 10, 30, 12);
    const at = await played({
      expression: "*/10 * 25-31 * *",
      from,
      stops: [{ from: Date.UTC(2026, 10, 26), to: Date.UTC(2026, 10, 28) }],
      to: now,
    });
    expect(
      await hoursOf(at, now, [
        Date.UTC(2026, 10, 1),
        Date.UTC(2026, 10, 14),
        Date.UTC(2026, 10, 24),
        Date.UTC(2026, 10, 27),
      ])
    ).toEqual([24, 24, 24, 0]);
  });

  test("a job read in a zone, its clocks changed over a weekend: the weekend is observed, a stop is not", async () => {
    const from = Date.UTC(2026, 9, 19);
    const now = Date.UTC(2026, 9, 30, 12);
    const at = await played({
      expression: "*/5 9-17 * * 1-5",
      from,
      stops: [
        { from: Date.UTC(2026, 9, 27, 10), to: Date.UTC(2026, 9, 29, 10) },
      ],
      to: now,
      zone: "Europe/Berlin",
    });
    expect(
      await hoursOf(at, now, [
        Date.UTC(2026, 9, 24),
        Date.UTC(2026, 9, 25),
        Date.UTC(2026, 9, 28),
      ])
    ).toEqual([24, 24, 0]);
  });

  test("days off moved by an edit: the weekend before is still observed", async () => {
    const now = monday + 8 * day;
    const at = await played({
      expression: "* * * * 1-5",
      stops: [],
      to: now,
    });
    at.at(now);
    must(await editMonitor(at.storage, key, at.id, job("* * * * 0-4")));
    expect(await hoursOf(at, now + hour, weekend)).toEqual([24, 24]);
  });

  test.each([
    ["7d", stopped.to + 20 * minute],
    ["30d", stopped.to + 20 * minute],
    ["90d", stopped.to + 40 * day],
  ] as const)(
    "the chart of %s: its line breaks at the stop and runs on over the weekend",
    async (range, now) => {
      const at = await played({ expression: "* * * * 1-5", to: now });
      await seal(at, now);
      const { chart } = await detailOf(at, now, range);
      const runs = chart ? chartGeometry(chart, undefined, "ltr").runs : [];
      expect(runs).toHaveLength(2);
      const [before = 0, after = 0] = [runs[0]?.at(-1)?.at, runs[1]?.at(0)?.at];
      expect(before).toBeLessThan(stopped.from);
      expect(after).toBeGreaterThan(stopped.to - 6 * hour);
    }
  );
});
