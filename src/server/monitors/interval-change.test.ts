import { afterEach, describe, expect, test } from "bun:test";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { createComponent } from "@/server/pages/components.ts";
import {
  d0,
  day,
  hour,
  minute,
  must,
  type PagesScratch,
  scratchPages,
  site,
} from "@/server/pages/fixture.ts";
import { readOverview } from "@/server/pages/overview.ts";
import { createPage, savePage } from "@/server/pages/pages.ts";
import { readReport } from "@/server/reports/report.ts";
import { sealClosedDays } from "@/server/scheduler/sealing.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { isReadable } from "@/shared/schemas/monitor.ts";
import { defaultCustomization } from "@/shared/schemas/page.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { readMonitorDays } from "./days.ts";
import { readMonitorDetail } from "./detail.ts";
import { editMonitor } from "./monitors.ts";

const key = await scratchInstallKey();
const noon = d0 + 12 * hour;
/** The site is down from an hour before the interval changes to an hour after. */
const down = { from: noon - hour, to: noon + hour };

let scratch: PagesScratch | undefined;

afterEach(async () => {
  await scratch?.cleanup();
  scratch = undefined;
});

/** Records a check of the monitor at each time, up unless the site was down then. */
async function record(
  storage: Storage,
  monitorId: string,
  times: readonly number[],
  isDown: (at: number) => boolean = () => false
): Promise<void> {
  await storage.transfer.writeChecks(
    times.map((startedAt) => ({
      attempts: 1,
      bytes: 0,
      monitorId,
      reason: isDown(startedAt) ? reasons.timeout : reasons.ok,
      responseMs: isDown(startedAt) ? undefined : 120,
      result: isDown(startedAt) ? "down" : "up",
      startedAt,
      statusCode: undefined,
    }))
  );
}

interface Change {
  readonly after: number;
  readonly before: number;
  /** How long after 01:00 no check ran, as while the install was stopped. */
  readonly silent: number;
}

/** A monitor on a published page, checked every `before` from midnight, its interval edited at noon, then checked every `after` up to `to`. */
async function changedAtNoon({ after, before, silent }: Change, to: number) {
  scratch = await scratchPages(d0);
  const { at, storage } = scratch;
  const { id } = await storage.monitors.create({ ...site, intervalMs: before });
  const component = await createComponent(storage, {
    description: undefined,
    monitorIds: [id],
    name: { ar: "المتجر" },
    status: "operational",
  });
  must(component);
  const page = await createPage(storage, {
    locale: "ar",
    slug: "main",
    title: "الحالة",
  });
  must(page);
  const pageId = page.page.id;
  const saved = await savePage(storage, pageId, {
    customDomain: undefined,
    customization: defaultCustomization,
    isDefault: page.page.isDefault,
    layout: [{ componentId: component.component.id, kind: "component" }],
    locale: "ar",
    published: true,
    slug: "main",
    title: { ar: "الحالة" },
  });
  must(saved);
  await storage.outages.open(id, down.from, reasons.timeout);
  at(noon);
  const edited = await editMonitor(storage, key, id, {
    ...site,
    intervalMs: after,
  });
  must(edited);
  await storage.outages.close(id, down.to);
  const times: number[] = [];
  for (let time = d0; time < to; time += time < noon ? before : after) {
    if (time <= d0 + hour || time >= d0 + hour + silent) {
      times.push(time);
    }
  }
  await record(
    storage,
    id,
    times,
    (time) => time >= down.from && time < down.to
  );
  return { id, pageId, storage };
}

/** The day's figures on every surface that shows them, read at `now`. */
async function figures(
  { id, pageId, storage }: Awaited<ReturnType<typeof changedAtNoon>>,
  now: number
) {
  const date = "2026-09-01";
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
      { from: date, id, subject: "monitor", target: 99.9, to: date },
      now
    ),
  ]);
  must(admin);
  must(overview);
  must(report);
  const [item] = overview.document.items;
  const shown = item?.kind === "component" ? item.component : undefined;
  const cell = shown?.days?.find((each) => each.date === date);
  const bar = admin.detail.days.find((each) => each.date === date);
  return {
    admin: admin.detail.uptime.find((each) => each.window === "90d"),
    adminBar: { downtimeMs: bar?.downtimeMs, observedMs: bar?.observedMs },
    // The chart reads 24 hours, which start before the day's first check.
    chartGapMs: admin.detail.chart?.gaps
      .filter((gap) => gap.from >= d0)
      .reduce((sum, gap) => sum + gap.to - gap.from, 0),
    publicBar: { downtimeMs: cell?.downtimeMs, observedMs: cell?.observedMs },
    publicUptime: shown?.uptime?.percent,
    report: {
      downtimeMs: report.report.subject.figures.downtimeMs,
      observedMs: report.report.subject.figures.observedMs,
    },
  };
}

// 18 hours in, 2 of them down. A silence of 8 minutes is under two five-minute checks and over two of 30 seconds.
const cases: [string, Change & { observedMs: number; percent: number }][] = [
  [
    "every five minutes, then every 30 seconds",
    {
      after: 30_000,
      before: 5 * minute,
      observedMs: 18 * hour,
      // 16 of 18 hours.
      percent: 88.88,
      silent: 0,
    },
  ],
  [
    "every 30 seconds with 8 minutes unchecked, then every five minutes",
    {
      after: 5 * minute,
      before: 30_000,
      observedMs: 18 * hour - 8 * minute,
      // 952 of 1,072 minutes.
      percent: 88.8,
      silent: 8 * minute,
    },
  ],
];

/** The first day's observed time at `now` of a monitor checked at `times`. */
async function observedOf(
  { storage }: PagesScratch,
  id: string,
  times: readonly number[],
  now: number
): Promise<number | undefined> {
  await record(storage, id, times);
  const days = await readMonitorDays(storage, await storage.monitors.list(), {
    days: 1,
    now,
  });
  return days.get(id)?.[0]?.observedMs;
}

describe("the uptime of the day a monitor's interval changed", () => {
  for (const [title, { observedMs, percent, ...change }] of cases) {
    test(`checked ${title}: each half is judged by its own interval, on every surface`, async () => {
      const now = d0 + 18 * hour;
      const shown = await figures(await changedAtNoon(change, now), now);
      const day1 = { downtimeMs: 2 * hour, observedMs };
      expect(shown).toEqual({
        admin: { ...day1, window: "90d" },
        adminBar: day1,
        chartGapMs: change.silent,
        publicBar: day1,
        publicUptime: percent,
        report: day1,
      });
    });

    test(`checked ${title}: the sealed day says what its checks say`, async () => {
      const now = d0 + 30 * hour;
      const install = await changedAtNoon(change, now);
      const { storage } = install;
      await sealClosedDays(storage, {
        cutoff: d0 + day,
        isStopped: () => false,
        monitors: (await storage.monitors.list()).filter(isReadable),
        now,
        timeZone: "UTC",
      });
      const shown = await figures(install, now);
      // The rest of the first day was observed whole.
      const day1 = { downtimeMs: 2 * hour, observedMs: observedMs + 6 * hour };
      expect(shown).toMatchObject({
        // The admin's figure reads the raw checks, sealed or not, up to now.
        admin: { downtimeMs: 2 * hour, observedMs: observedMs + 12 * hour },
        adminBar: day1,
        publicBar: day1,
        report: day1,
      });
    });
  }

  test("changed forty times between 20 seconds and a day: every minute was observed", async () => {
    scratch = await scratchPages(d0);
    const { at, storage } = scratch;
    const { id } = await storage.monitors.create({
      ...site,
      intervalMs: day,
    });
    const times = [d0];
    const quarter = 15 * minute;
    for (let edit = 1; edit <= 40; edit += 1) {
      const time = d0 + edit * quarter;
      at(time);
      // biome-ignore lint/performance/noAwaitInLoops: one edit after another
      const edited = await editMonitor(storage, key, id, {
        ...site,
        intervalMs: edit % 2 === 1 ? 20_000 : day,
      });
      must(edited);
      times.push(time);
      if (edit % 2 === 1) {
        for (
          let check = time + 20_000;
          check < time + quarter;
          check += 20_000
        ) {
          times.push(check);
        }
      }
    }
    expect(await observedOf(scratch, id, times, d0 + 11 * hour)).toBe(
      11 * hour
    );
  });

  test("lengthened while the monitor is paused: the pause is no data", async () => {
    scratch = await scratchPages(d0);
    const { at, storage } = scratch;
    const { id } = await storage.monitors.create({
      ...site,
      intervalMs: 30_000,
    });
    at(d0 + hour);
    await storage.monitors.pause([id]);
    at(d0 + hour + 5 * minute);
    const edited = await editMonitor(storage, key, id, {
      ...site,
      intervalMs: hour,
    });
    must(edited);
    at(d0 + hour + 50 * minute);
    await storage.monitors.resume([id]);
    const times: number[] = [];
    for (let time = d0; time <= d0 + hour; time += 30_000) {
      times.push(time);
    }
    times.push(d0 + hour + 50 * minute, d0 + 2 * hour + 50 * minute);
    expect(await observedOf(scratch, id, times, d0 + 3 * hour)).toBe(
      3 * hour - 50 * minute
    );
  });
});
