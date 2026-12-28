import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readSamples } from "@/server/metrics/scrape.ts";
import { readComponentDays } from "@/server/pages/components.ts";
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
import { readHistory } from "@/server/pages/views.ts";
import { readReport } from "@/server/reports/report.ts";
import { sealClosedDays } from "@/server/scheduler/sealing.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { isReadable } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { readMonitorDays } from "./days.ts";
import { figures, record, shownOnPage } from "./fixture.ts";

let scratch: PagesScratch | undefined;

afterEach(async () => {
  await scratch?.cleanup();
  scratch = undefined;
});

/** Down from 05:00; Raaqeb stopped from 06:00 to 12:00, the outage open; the first check back closes it. */
const outage = { from: d0 + 5 * hour, to: d0 + 12 * hour };
const stopped = { from: d0 + 6 * hour, to: d0 + 12 * hour };
/** The last check before the stop was at 05:59. */
const downtimeMs = 59 * minute;
const unseenMs = 6 * hour + minute;

/** So many monitors on one page, checked every minute from midnight to `to` but while Raaqeb was stopped. */
async function stoppedInstall(to: number, count = 1) {
  scratch = await scratchPages(d0);
  const { storage } = scratch;
  const times: number[] = [];
  for (let at = d0; at < to; at += minute) {
    if (at < stopped.from || at >= stopped.to) {
      times.push(at);
    }
  }
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
    const { id } = await storage.monitors.create({
      ...site,
      intervalMs: minute,
      name: `m${index}`,
    });
    await storage.outages.open(id, outage.from, reasons.timeout);
    await storage.outages.close(id, outage.to);
    await record(
      storage,
      id,
      times,
      (at) => at >= outage.from && at < outage.to
    );
    ids.push(id);
  }
  const [id = ""] = ids;
  return { id, pageId: await shownOnPage(storage, ids), storage };
}

async function seal(storage: Storage, now: number): Promise<void> {
  await sealClosedDays(storage, {
    cutoff: Math.floor(now / day) * day,
    isStopped: () => false,
    monitors: (await storage.monitors.list()).filter(isReadable),
    now,
    timeZone: "UTC",
  });
}

describe("a day the install was stopped for six hours with an outage open", () => {
  test("the same day: every surface counts the outage only while checks ran", async () => {
    const now = d0 + 20 * hour;
    const install = await stoppedInstall(now);
    const observedMs = 20 * hour - unseenMs;
    const day1 = { downtimeMs, observedMs };
    expect(await figures(install, now)).toEqual({
      admin: { ...day1, window: "90d" },
      adminBar: day1,
      outages: 1,
      publicBar: day1,
      publicUptime: 92.96,
      report: day1,
    });
    const [sample] = await readSamples(install.storage, now);
    expect(sample?.uptime).toBeCloseTo(1 - downtimeMs / observedMs, 10);
  });

  for (const [title, days] of [
    ["a day later", 1],
    // Past the raw window, where the admin's figure reads the hourly rollups too.
    ["forty days later", 40],
  ] as const) {
    test(`sealed and read ${title}: the same downtime on every surface`, async () => {
      const install = await stoppedInstall(d0 + day);
      const now = d0 + (days + 1) * day;
      await seal(install.storage, now);
      const day1 = { downtimeMs, observedMs: day - unseenMs };
      const shown = await figures(install, now);
      expect(shown).toMatchObject({
        adminBar: day1,
        publicBar: day1,
        report: day1,
      });
      expect(shown.admin?.downtimeMs).toBe(downtimeMs);
    });
  }

  test("a report lists each outage of the day with its own time", async () => {
    const { id, storage } = await stoppedInstall(d0 + day);
    const second = { from: d0 + 15 * hour, to: d0 + 15 * hour + 30 * minute };
    await storage.outages.open(id, second.from, reasons.timeout);
    await storage.outages.close(id, second.to);
    const now = d0 + 2 * day;
    await seal(storage, now);
    const date = "2026-09-01";
    const read = await readReport(
      storage,
      { from: date, id, subject: "monitor", target: 99.9, to: date },
      now
    );
    must(read);
    expect(
      read.report.worst.map((each) => [each.startedAt, each.downtimeMs])
    ).toEqual([
      [outage.from, downtimeMs],
      [second.from, 30 * minute],
    ]);
    expect(read.report.subject.figures.downtimeMs).toBe(
      downtimeMs + 30 * minute
    );
  });

  test("a component of two monitors down together: their shared time counts once", async () => {
    const now = d0 + 20 * hour;
    const shown = await figures(await stoppedInstall(now, 2), now);
    expect(shown.publicBar.downtimeMs).toBe(downtimeMs);
  });

  for (const [title, sealed] of [
    ["the same day", false],
    ["once sealed", true],
  ] as const) {
    test(`an outage only the last check before the stop saw, ${title}: counted, and none says 100%`, async () => {
      scratch = await scratchPages(d0);
      const { storage } = scratch;
      const { id } = await storage.monitors.create({
        ...site,
        intervalMs: minute,
      });
      await storage.outages.open(id, stopped.from, reasons.timeout);
      await storage.outages.close(id, stopped.to);
      const times: number[] = [];
      for (let at = d0; at < d0 + day; at += minute) {
        if (at <= stopped.from || at >= stopped.to) {
          times.push(at);
        }
      }
      await record(storage, id, times, (at) => at === stopped.from);
      const now = d0 + (sealed ? 2 * day : day);
      if (sealed) {
        await seal(storage, now);
      }
      const pageId = await shownOnPage(storage, [id]);
      const install = { id, pageId, storage };
      const shown = await figures(install, sealed ? now : now - 1);
      for (const each of [
        shown.admin,
        shown.adminBar,
        shown.publicBar,
        shown.report,
      ]) {
        expect(each?.downtimeMs).toBe(1);
      }
      expect(shown.publicUptime).toBe(99.999_99);
      expect(shown.outages).toBe(1);
    });
  }
});

describe("an outage over the end of August, the install stopped from 23:10 until noon", () => {
  const every = 5 * minute;
  /** Down at 23:00 and 23:05, and up at the first check back. */
  const down = { from: d0 - hour, to: d0 + 12 * hour };
  const lastSeen = down.from + every;

  /** Checked every five minutes from 1 August to `to` but while Raaqeb was stopped, each closed day sealed. */
  async function overTheMonth(to: number) {
    const august = d0 - 31 * day;
    scratch = await scratchPages(august);
    const { storage } = scratch;
    const { id } = await storage.monitors.create({
      ...site,
      intervalMs: every,
    });
    const times: number[] = [];
    for (let at = august; at < to; at += every) {
      if (at <= lastSeen || at >= down.to) {
        times.push(at);
      }
    }
    await record(storage, id, times, (at) => at >= down.from && at < down.to);
    await storage.outages.open(id, down.from, reasons.timeout);
    await storage.outages.close(id, down.to);
    await seal(storage, to);
    return { id, pageId: await shownOnPage(storage, [id]), storage };
  }

  test("read on 3 September: no cell, month or report the outage ran in says 100% or no outage", async () => {
    const now = d0 + 2 * day + hour;
    const install = await overTheMonth(now);
    const month = async (name: string) => {
      const read = await readHistory(
        install.storage,
        install.pageId,
        name,
        now
      );
      must(read);
      const [shown] = read.document.components ?? [];
      return [shown?.downtimeMs, shown?.uptime.percent];
    };
    const first = await figures(install, now);
    const seenDown = { downtimeMs: 1, observedMs: 12 * hour };
    expect(first).toMatchObject({
      adminBar: seenDown,
      outages: 1,
      publicBar: seenDown,
      report: seenDown,
    });
    expect(await month("2026-09")).toEqual([1, 99.999_99]);
    // August keeps the five minutes the outage was seen for, and 31 August too.
    const last = await figures(install, now, "2026-08-31");
    expect(last.publicBar).toEqual({
      downtimeMs: every,
      observedMs: 23 * hour + every,
    });
    expect(await month("2026-08")).toEqual([every, 99.98]);
    const september = await readReport(
      install.storage,
      {
        from: "2026-09-01",
        id: install.id,
        subject: "monitor",
        target: 99.9,
        to: "2026-09-02",
      },
      now
    );
    must(september);
    expect(september.report.subject).toMatchObject({
      figures: { downtimeMs: 1, outages: 1 },
      uptime: { decimals: 5, percent: 99.999_99 },
    });
  });

  test("the day after it is over: its own figures are whole, and a day it did not run in says 100%", async () => {
    const now = d0 + 2 * day + hour;
    const shown = await figures(await overTheMonth(now), now, "2026-09-02");
    expect(shown).toMatchObject({
      outages: 0,
      publicBar: { downtimeMs: 0, observedMs: day },
    });
  });

  test("90 days that begin on 1 September: the page and the monitor's figure stay under 100%", async () => {
    const install = await overTheMonth(d0 + day);
    const { id, storage } = install;
    const rollup = {
      averageMs: 120,
      degraded: 0,
      failed: 0,
      maxMs: 120,
      minMs: 120,
      monitorId: id,
    };
    const after = Array.from({ length: 88 }, (_, index) => d0 + index * day);
    await storage.transfer.writeRollups(
      "day",
      after.slice(1).map((at) => ({
        ...rollup,
        at,
        checks: 288,
        observedMs: day,
      }))
    );
    await storage.transfer.writeRollups(
      "hour",
      after.slice(1).flatMap((at) =>
        Array.from({ length: 24 }, (_, index) => ({
          ...rollup,
          at: at + index * hour,
          checks: 12,
          observedMs: hour,
        }))
      )
    );
    // The bars' first day is 1 September; the monitor's own window begins at 06:00 of it.
    const bars = await figures(install, d0 + 89 * day + 6 * hour);
    expect(bars.publicUptime).toBe(99.999_99);
    const own = await figures(install, d0 + 90 * day + 6 * hour);
    expect(own.admin?.downtimeMs).toBe(1);
  });
});

describe("a monitor that went down on 31 August and gets no more checks, beside one that stays up", () => {
  const every = 5 * minute;
  const now = d0 + 2 * day + hour;

  /** Both on one component of a page, and in one group. */
  async function silentBesideUp(sealed: boolean) {
    scratch = await scratchPages(d0 - day);
    const { storage } = scratch;
    const ids: string[] = [];
    for (const [name, to] of [
      ["silent", d0 - hour],
      ["up", now],
    ] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
      const { id } = await storage.monitors.create({
        ...site,
        group: "shop",
        intervalMs: every,
        name,
      });
      const times: number[] = [];
      for (let at = d0 - day; at <= to; at += every) {
        times.push(at);
      }
      await record(storage, id, times, (at) => name === "silent" && at === to);
      ids.push(id);
    }
    await storage.outages.open(ids[0] ?? "", d0 - hour, reasons.timeout);
    if (sealed) {
      await seal(storage, now);
    }
    return { ids, pageId: await shownOnPage(storage, ids), storage };
  }

  for (const sealed of [false, true]) {
    test(`${sealed ? "sealed" : "unsealed"} days: its component, group and page count it and stay under 100%`, async () => {
      const { ids, pageId, storage } = await silentBesideUp(sealed);
      const [component] = await storage.components.list();
      const days = await readComponentDays(
        storage,
        component ? [component] : [],
        {
          days: 3,
          now,
        },
        await storage.monitors.list()
      );
      expect(
        days.get(component?.id ?? "")?.map((each) => each.downtimeMs)
      ).toEqual([1, 1, 1]);
      const history = await readHistory(storage, pageId, "2026-09", now);
      must(history);
      // A month has a figure once its days are sealed.
      expect(history.document.components?.[0]?.uptime.percent).toBe(
        sealed ? 99.999_99 : undefined
      );
      const reported = async (
        subject: "component" | "group" | "monitor" | "page",
        id: string
      ) => {
        const read = await readReport(
          storage,
          { from: "2026-09-01", id, subject, target: 99.9, to: "2026-09-02" },
          now
        );
        must(read);
        const { figures: shown, uptime } = read.report.subject;
        return [uptime?.percent, shown.outages];
      };
      const counted = [99.999_99, 1];
      expect(await reported("component", component?.id ?? "")).toEqual(counted);
      expect(await reported("group", "shop")).toEqual(counted);
      expect(await reported("page", pageId)).toEqual(counted);
      // Alone, nothing of it was observed.
      expect(await reported("monitor", ids[0] ?? "")).toEqual([undefined, 0]);
      expect(await reported("monitor", ids[1] ?? "")).toEqual([100, 0]);
    });
  }
});

/** A fleet of 200 over so many sealed days, each with a gap of five minutes; 20 of it fail for three minutes 40 times a day. */
async function flapping(days: number) {
  scratch = await scratchPages(d0);
  const { storage } = scratch;
  const ids: string[] = [];
  const rollup = {
    averageMs: 100,
    checks: 60,
    degraded: 0,
    failed: 0,
    maxMs: 200,
    minMs: 50,
  };
  for (let index = 0; index < 200; index += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
    const { id } = await storage.monitors.create({
      ...site,
      intervalMs: minute,
      name: `m${index}`,
    });
    ids.push(id);
  }
  const failing = ids.slice(0, 20);
  const each = (count: number) => Array.from({ length: count }, (_, i) => i);
  await storage.transfer.writeRollups(
    "day",
    ids.flatMap((monitorId) =>
      each(days).map((index) => ({
        ...rollup,
        at: d0 + index * day,
        monitorId,
        observedMs: day - 5 * minute,
      }))
    )
  );
  await storage.transfer.writeRollups(
    "hour",
    failing.flatMap((monitorId) =>
      each(days * 24).map((index) => ({
        ...rollup,
        at: d0 + index * hour,
        monitorId,
        observedMs: index % 24 === 3 ? hour - 5 * minute : hour,
      }))
    )
  );
  await storage.transfer.writeOutages(
    failing.flatMap((monitorId) =>
      each(days * 40).map((index) => ({
        acknowledgedAt: undefined,
        announcedAt: undefined,
        endedAt: d0 + index * 36 * minute + 3 * minute,
        monitorId,
        reason: reasons.timeout,
        startedAt: d0 + index * 36 * minute,
      }))
    )
  );
  return { failing, storage };
}

test("a fleet of 200, 20 of them flapping: the hours of those 20 alone, in one read", async () => {
  const days = 30;
  const { failing, storage } = await flapping(days);
  const read = spyOn(storage.checks, "hoursOfDays");
  const bars = await readMonitorDays(storage, await storage.monitors.list(), {
    days: days + 1,
    now: d0 + days * day + hour,
  });
  expect(read).toHaveBeenCalledTimes(1);
  const [asked] = read.mock.calls[0] ?? [];
  expect([...(asked?.keys() ?? [])].toSorted()).toEqual(failing.toSorted());
  const answered = await storage.checks.hoursOfDays(asked ?? new Map());
  const rows = [...answered.values()].reduce(
    (sum, hours) => sum + hours.length,
    0
  );
  expect(rows).toBe(20 * days * 24);
  // 40 outages of three minutes.
  expect(bars.get(failing[0] ?? "")?.[0]?.downtimeMs).toBe(2 * hour);
}, 30_000);
