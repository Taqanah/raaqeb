import { afterEach, describe, expect, test } from "bun:test";
import { evaluationAt } from "@/server/checks/heartbeat.ts";
import { createComponent } from "@/server/pages/components.ts";
import {
  day,
  hour,
  must,
  type PagesScratch,
  scratchPages,
  site,
} from "@/server/pages/fixture.ts";
import { readOverview } from "@/server/pages/overview.ts";
import { createPage, savePage } from "@/server/pages/pages.ts";
import { readReport } from "@/server/reports/report.ts";
import {
  createNightlyJob,
  type NightlyJob,
} from "@/server/scheduler/nightly.ts";
import { sealClosedDays } from "@/server/scheduler/sealing.ts";
import { timeZone } from "@/server/settings/clock.ts";
import { runSql } from "@/server/storage/fixture.ts";
import type { Span } from "@/shared/domain/uptime.ts";
import { isReadable } from "@/shared/schemas/monitor.ts";
import { defaultCustomization } from "@/shared/schemas/page.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { readMonitorDetail } from "./detail.ts";
import { pauseMonitors, resumeMonitors } from "./monitors.ts";

/** A Sunday. */
const sunday = Date.UTC(2026, 8, 20);
const weekly = "0 3 * * 0";
const weekdays = "0 9 * * 1-5";

let scratch: PagesScratch | undefined;

afterEach(async () => {
  await scratch?.cleanup();
  scratch = undefined;
});

interface Life {
  readonly days: number;
  /** The days between two nights' jobs, one as a rule; the last day always has its night. */
  readonly every?: number;
  readonly expression: string;
  /** The run that never came, by the day it was due. */
  readonly missed?: number;
  /** When the monitor was paused: no window is judged. */
  readonly paused?: Span;
  /** When Raaqeb was stopped: no window is judged and no night's job runs. */
  readonly stopped?: Span;
  /** When a maintenance window covered it. */
  readonly window?: Span;
}

/** A job on a published page, lived day by day: each window's check, the outage of a missed run, and the night's job after each day. */
async function lived(life: Life) {
  const { days, every = 1, expression, missed, paused, stopped, window } = life;
  scratch = await scratchPages(sunday);
  const { at, storage } = scratch;
  await storage.settings.set(timeZone, "UTC");
  const config = {
    graceMs: hour,
    schedule: { expression, kind: "cron" },
    type: "heartbeat",
  } as const;
  const { id } = await storage.monitors.create({ ...site, config });
  const component = await createComponent(storage, {
    description: undefined,
    monitorIds: [id],
    name: { ar: "النسخ" },
    status: "operational",
  });
  must(component);
  const page = await createPage(storage, {
    locale: "ar",
    slug: "main",
    title: "الحالة",
  });
  must(page);
  must(
    await savePage(storage, page.page.id, {
      customDomain: undefined,
      customization: defaultCustomization,
      isDefault: page.page.isDefault,
      layout: [{ componentId: component.component.id, kind: "component" }],
      locale: "ar",
      published: true,
      slug: "main",
      title: { ar: "الحالة" },
    })
  );
  if (window) {
    await storage.maintenance.create({
      componentIds: [component.component.id],
      endsAt: window.to,
      message: { ar: "نص" },
      startsAt: window.from,
      title: { ar: "صيانة" },
    });
  }
  const isOff = (time: number) =>
    stopped !== undefined && time >= stopped.from && time < stopped.to;
  const nightlyOf = () =>
    createNightlyJob(storage, {
      bump: async () => {
        await storage.bump();
      },
      isStopped: () => false,
    });
  const nightOf = async (job: NightlyJob, time: number) => {
    job.run(time, (await storage.monitors.list()).filter(isReadable), "UTC");
    await job.idle();
  };
  const nightly = nightlyOf();
  const end = sunday + days * day;
  let next = evaluationAt(config, sunday, "UTC")?.at ?? end;
  for (let start = sunday; start < end; start += day) {
    if (start === paused?.from) {
      at(start);
      // biome-ignore lint/performance/noAwaitInLoops: one day after another
      await pauseMonitors(storage, [id]);
      next = paused.to < end ? Number.MAX_SAFE_INTEGER : end;
    }
    if (start === paused?.to) {
      at(start);
      await resumeMonitors(storage, [id]);
      next = evaluationAt(config, start, "UTC")?.at ?? end;
    }
    while (next < start + day) {
      // A window that ends while Raaqeb is stopped is judged at the start.
      const judged = isOff(next) ? (stopped?.to ?? next) : next;
      if (judged >= start + day) {
        next = judged;
        break;
      }
      at(judged);
      const isDown = missed !== undefined && start === sunday + missed * day;
      // biome-ignore lint/performance/noAwaitInLoops: one day after another
      await storage.transfer.writeChecks([
        {
          attempts: 1,
          bytes: 0,
          monitorId: id,
          reason: isDown ? reasons.heartbeat_late : reasons.ok,
          responseMs: undefined,
          result: isDown ? "down" : "up",
          startedAt: judged,
          statusCode: undefined,
        },
      ]);
      await (isDown
        ? storage.outages.open(id, judged, reasons.heartbeat_late)
        : storage.outages.close(id, judged));
      next = evaluationAt(config, judged, "UTC")?.at ?? end;
    }
    const night = start + day + hour;
    if (!isOff(night) && (end - start - day) % (every * day) === 0) {
      at(night);
      await storage.maintenance.advance(night);
      await nightOf(nightly, night);
    }
  }
  const { location } = scratch;
  return {
    end,
    id,
    location,
    night: (time: number) => nightOf(nightlyOf(), time),
    pageId: page.page.id,
    storage,
  };
}

const dateOf = (time: number) => new Date(time).toISOString().slice(0, 10);

/** The closed days from the first run on, on every surface that shows them, read at noon after the last. */
async function surfaces(
  { end, id, pageId, storage }: Awaited<ReturnType<typeof lived>>,
  from = sunday
) {
  const now = end + 12 * hour;
  const to = dateOf(end - day);
  const [admin, overview, report] = await Promise.all([
    readMonitorDetail(storage, id, {
      now,
      range: "24h",
      requestOrigin: undefined,
    }),
    readOverview(storage, pageId, now),
    // The management API's uptime is this report's subject.
    readReport(
      storage,
      { from: dateOf(from), id, subject: "monitor", target: 99.9, to },
      now
    ),
  ]);
  must(admin);
  must(overview);
  must(report);
  const [item] = overview.document.items;
  const shown = item?.kind === "component" ? item.component : undefined;
  const closed = <T extends { readonly date: string }>(
    all: readonly T[] = []
  ) => all.filter(({ date }) => date >= dateOf(from) && date <= to);
  const { figures } = report.report.subject;
  return {
    bar: closed(admin.detail.days),
    figure: admin.detail.uptime.find(({ window }) => window === "90d"),
    lastDay: admin.detail.uptime.find(({ window }) => window === "24h"),
    outages: admin.detail.outages,
    page: closed(shown?.days),
    pagePercent: shown?.uptime?.percent,
    report: figures,
  };
}

const downtimeOf = (days: readonly { readonly downtimeMs: number }[]) =>
  days.reduce((sum, { downtimeMs }) => sum + downtimeMs, 0);

/** The days with no data. */
const emptyOf = (
  days: readonly { readonly date: string; readonly observedMs: number }[]
) => days.filter(({ observedMs }) => observedMs === 0).map(({ date }) => date);

describe("the closed days on which a job had no check", () => {
  test("a weekly job that missed a run and was down for seven days: seven days on every surface", async () => {
    const at = await lived({ days: 84, expression: weekly, missed: 28 });
    const shown = await surfaces(at);
    const [outage] = shown.outages;
    expect((outage?.endedAt ?? 0) - (outage?.startedAt ?? 0)).toBe(7 * day);
    expect({
      bar: downtimeOf(shown.bar),
      figure: shown.figure?.downtimeMs,
      page: downtimeOf(shown.page),
      report: shown.report.downtimeMs,
    }).toEqual({
      bar: 7 * day,
      figure: 7 * day,
      page: 7 * day,
      report: 7 * day,
    });
    expect(shown.report.outages).toBe(1);
    // 7 of the days from the first check, 84 less four hours, and today's twelve hours.
    expect(shown.pagePercent).toBe(91.69);
  });

  test.each([
    ["weekly", weekly, 84],
    ["on weekdays", weekdays, 84],
    ["monthly", "0 3 1 * *", 100],
    ["once a year", "0 3 21 9 *", 130],
  ])(
    "a job that runs %s, none missed: no day without data",
    async (_, expression, days) => {
      const at = await lived({ days, every: days > 84 ? 7 : 1, expression });
      // From its first check on, as far back as the bar goes.
      const first =
        expression === "0 3 1 * *" ? Date.UTC(2026, 9, 1) : sunday + day;
      const shown = await surfaces(at, Math.max(first, at.end - 89 * day));
      expect({
        bar: emptyOf(shown.bar),
        page: emptyOf(shown.page),
      }).toEqual({ bar: [], page: [] });
      expect(shown.report.downtimeMs).toBe(0);
    }
  );

  test("a job each morning, Raaqeb stopped for five days: those days stay without data", async () => {
    const monday = sunday + 15 * day;
    const at = await lived({
      days: 28,
      expression: "0 9 * * *",
      stopped: { from: monday, to: monday + 5 * day },
    });
    const { bar, page } = await surfaces(at);
    const off = [0, 1, 2, 3, 4].map((index) => dateOf(monday + index * day));
    expect({ bar: emptyOf(bar), page: emptyOf(page) }).toEqual({
      bar: off,
      page: off,
    });
  });

  test("a weekly job paused past two of its runs: the pause has no data, its first nights included", async () => {
    const monday = sunday + 15 * day;
    const at = await lived({
      days: 60,
      expression: weekly,
      paused: { from: monday, to: monday + 20 * day },
    });
    const { bar } = await surfaces(at);
    expect(emptyOf(bar)).toEqual(
      Array.from({ length: 20 }, (_, index) => dateOf(monday + index * day))
    );
  });

  test("a weekly job's quiet days, observed whole: one row each, none for their hours", async () => {
    const at = await lived({ days: 84, expression: weekly });
    const rows = async (table: string) =>
      Number(
        (
          await runSql(
            at.location,
            `SELECT COUNT(*) AS n FROM ${table} WHERE checks = 0`
          )
        )[0]?.n
      );
    expect(await rows("daily_rollups")).toBe(72);
    // Those of the twelve days with a check, but for the hour of the check and the four before the first.
    expect(await rows("hourly_rollups")).toBe(12 * 23 - 4);
  });

  test("the first night, stopped after one monitor: the next pass fills the rest, and nothing twice", async () => {
    const at = await lived({ days: 56, expression: weekly });
    const monitor = await at.storage.monitors.find(at.id);
    if (!(monitor && isReadable(monitor))) {
      throw new Error("expected the job");
    }
    const { id: other } = await at.storage.monitors.create({
      ...site,
      config: monitor.config,
      name: "Other",
    });
    const checks = await at.storage.checks.range(at.id, 0, at.end);
    await at.storage.transfer.writeChecks(
      checks.map((check) => ({ ...check, monitorId: other }))
    );
    await runSql(at.location, "DELETE FROM daily_rollups WHERE checks = 0");
    const daily = async () =>
      (
        await runSql(
          at.location,
          "SELECT monitor_id, COUNT(*) AS n FROM daily_rollups WHERE checks = 0 GROUP BY monitor_id"
        )
      ).map((row) => Number(row.n));
    const pass = async (monitors: number) => {
      let asked = 0;
      return await sealClosedDays(at.storage, {
        cutoff: at.end,
        isStopped: () => {
          asked += 1;
          return asked > monitors;
        },
        monitors: (await at.storage.monitors.list()).filter(isReadable),
        now: at.end + hour,
        timeZone: "UTC",
      });
    };
    await pass(1);
    const [first] = await daily();
    expect(first).toBeGreaterThan(0);
    expect(await daily()).toHaveLength(1);
    expect(await pass(2)).toMatchObject({ failed: 0 });
    const filled = await daily();
    expect(filled).toHaveLength(2);
    expect(filled).toContain(first ?? 0);
    expect(await pass(2)).toMatchObject({ failed: 0 });
    expect(await daily()).toEqual(filled);
  });

  test.each([60, 290])(
    "a quarterly job paused for %d days, the pause still running: no day of it has data",
    async (long) => {
      const from = Date.UTC(2026, 9, 5);
      const at = await lived({
        days: (from - sunday) / day + long,
        every: 7,
        expression: "0 3 1 */3 *",
        paused: { from, to: Number.POSITIVE_INFINITY },
      });
      const shown = await surfaces(at, Math.max(from, at.end - 89 * day));
      const days = Math.min(long, 89);
      expect([emptyOf(shown.bar).length, emptyOf(shown.page).length]).toEqual([
        days,
        days,
      ]);
      // The day bars and the figure know of the four days before it alone, while they are kept.
      expect(shown.pagePercent).toBe(long > 90 ? undefined : 100);
    }
  );

  test("a check just before midnight, purged before its silence is a gap: the first quiet day goes too", async () => {
    const third = Date.UTC(2026, 9, 3);
    const at = await lived({
      days: 100,
      expression: "40 22 1 * *",
      paused: { from: third, to: third + 80 * day },
    });
    const { bar } = await surfaces(at, third - day);
    expect(emptyOf(bar)[0]).toBe(dateOf(third - day));
  });

  test("a monthly job late in the evening: the day of each run is observed whole", async () => {
    const at = await lived({ days: 100, expression: "0 22 1 * *" });
    const { bar } = await surfaces(at);
    const hours = [Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 1)].map(
      (time) =>
        (bar.find(({ date }) => date === dateOf(time))?.observedMs ?? 0) / hour
    );
    expect(hours).toEqual([24, 24]);
  });

  test("a monthly job the day after a month down: its page counts the hours before that run", async () => {
    const at = await lived({
      days: 73,
      expression: "0 22 1 * *",
      missed: 42,
    });
    const { figure, lastDay } = await surfaces(at);
    expect(lastDay).toMatchObject({
      downtimeMs: 11 * hour,
      observedMs: 24 * hour,
    });
    expect(figure?.downtimeMs).toBe(30 * day);
  });

  test("a maintenance window over a weekly job's quiet days: its time is left out of them", async () => {
    const tuesday = sunday + 16 * day;
    const at = await lived({
      days: 28,
      expression: weekly,
      window: { from: tuesday, to: tuesday + 1.5 * day },
    });
    const { bar } = await surfaces(at);
    expect(emptyOf(bar)).toEqual([dateOf(tuesday)]);
    expect(
      bar.find(({ date }) => date === dateOf(tuesday + day))?.observedMs
    ).toBe(day / 2);
    // The half the window left has its hours: its daily row alone would not say which.
    const hours = await at.storage.checks.rollups(
      at.id,
      "hour",
      tuesday,
      tuesday + 2 * day
    );
    expect(hours.map((each) => each.at)).toEqual(
      Array.from({ length: 12 }, (_, index) => tuesday + (36 + index) * hour)
    );
  });

  test("quiet days an install never sealed: the next night fills those whose checks are still kept", async () => {
    const at = await lived({ days: 56, expression: weekly, missed: 35 });
    // As an install left them that did not know such days.
    await runSql(at.location, "DELETE FROM daily_rollups WHERE checks = 0");
    await runSql(
      at.location,
      "DELETE FROM hourly_rollups WHERE hour / 86400000 * 86400000 NOT IN (SELECT day FROM daily_rollups)"
    );
    expect(downtimeOf((await surfaces(at)).bar)).toBe(day);
    await at.night(at.end + day / 2);
    const { bar, figure, page, report } = await surfaces(at);
    expect({
      bar: downtimeOf(bar),
      figure: figure?.downtimeMs,
      page: downtimeOf(page),
      report: report.downtimeMs,
    }).toEqual({
      bar: 7 * day,
      figure: 7 * day,
      page: 7 * day,
      report: 7 * day,
    });
    // Before the raw window nothing is left to judge by.
    expect(emptyOf(bar).at(-1)).toBe(dateOf(at.end - 31 * day));
  });
});
