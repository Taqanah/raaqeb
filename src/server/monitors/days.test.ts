import { afterEach, describe, expect, test } from "bun:test";
import {
  checksEvery,
  checksEveryMinute,
  d0,
  day,
  hour,
  minute,
  type PagesScratch,
  scratchPages,
  site,
} from "@/server/pages/fixture.ts";
import { steadyLimit } from "@/shared/domain/uptime.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { dayView, readMonitorDays } from "./days.ts";
import { readMonitorDetail } from "./detail.ts";

let scratch: PagesScratch | undefined;

afterEach(async () => {
  await scratch?.cleanup();
  scratch = undefined;
});

const today = d0 + day;
const noon = today + 12 * hour;

describe("a monitor's own days for the list's bar", () => {
  test("a day counts the monitor's outage over its observed time, with its mean response time", async () => {
    scratch = await scratchPages(today);
    const { storage } = scratch;
    const monitor = await storage.monitors.create(site);
    await checksEveryMinute(storage, monitor, today, today + 11 * hour, "up");
    await checksEveryMinute(storage, monitor, today + 11 * hour, noon, "down");
    await storage.outages.open(monitor.id, today + 11 * hour, reasons.timeout);
    const days = await readMonitorDays(storage, [monitor], {
      days: 2,
      now: noon,
    });
    expect(days.get(monitor.id)).toEqual([
      {
        day: d0,
        downtimeMs: 0,
        incidents: [],
        maintenance: [],
        observedMs: 0,
        responseMs: undefined,
      },
      {
        day: today,
        downtimeMs: hour,
        incidents: [],
        maintenance: [],
        observedMs: 12 * hour,
        responseMs: 120,
      },
    ]);
  });

  test("a sealed day keeps the mean response time of its checks, and a day of failed checks has none to show", async () => {
    scratch = await scratchPages(today);
    const { storage } = scratch;
    const monitor = await storage.monitors.create(site);
    await checksEveryMinute(storage, monitor, d0, d0 + 2 * hour, "up");
    await storage.checks.seal(monitor.id, d0, steadyLimit(40 * 60_000), []);
    await checksEveryMinute(storage, monitor, today, noon, "down");
    const days = await readMonitorDays(storage, [monitor], {
      days: 2,
      now: noon,
    });
    expect(days.get(monitor.id)?.map((each) => each.responseMs)).toEqual([
      120,
      undefined,
    ]);
  });

  test("a check that lands after its day was sealed: the day counts it before the next night seals it too", async () => {
    scratch = await scratchPages(today);
    const { storage } = scratch;
    const monitor = await storage.monitors.create(site);
    const seal = () =>
      storage.checks.seal(monitor.id, d0, steadyLimit(2 * 60_000), []);
    await checksEveryMinute(storage, monitor, d0, d0 + hour, "up");
    await seal();
    const read = async () => {
      const days = await readMonitorDays(storage, [monitor], {
        days: 2,
        now: noon,
      });
      const detail = await readMonitorDetail(storage, monitor.id, {
        holdOf: () => undefined,
        now: noon,
        range: "7d",
        requestOrigin: undefined,
      });
      return {
        day: days.get(monitor.id)?.[0],
        uptime: detail.ok && detail.detail.uptime,
      };
    };
    const short = await read();
    await checksEveryMinute(
      storage,
      monitor,
      d0 + hour,
      d0 + hour + 60_000,
      "up"
    );
    const late = await read();
    expect(late.day?.observedMs).toBe((short.day?.observedMs ?? 0) + 60_000);
    await seal();
    expect(await read()).toEqual(late);
  });

  test("a heartbeat monitor's run times are no response time on its bar", async () => {
    scratch = await scratchPages(today);
    const { storage } = scratch;
    const monitor = await storage.monitors.create({
      ...site,
      config: { schedule: { everyMs: hour, kind: "every" }, type: "heartbeat" },
    });
    await checksEveryMinute(storage, monitor, today, noon, "up");
    const days = await readMonitorDays(storage, [monitor], {
      days: 1,
      now: noon,
    });
    expect(days.get(monitor.id)?.map((each) => each.responseMs)).toEqual([
      undefined,
    ]);
  });

  test("a job of working hours, its past weekend read on each weekday: observed whole each time", async () => {
    scratch = await scratchPages(d0);
    const { storage } = scratch;
    const monitor = await storage.monitors.create({
      ...site,
      config: {
        schedule: { expression: "*/5 9-17 * * 1-5", kind: "cron" },
        type: "heartbeat",
      },
    });
    const friday = d0 + 3 * day;
    const sunday = friday + 2 * day;
    const monday = friday + 3 * day;
    const record = (from: number, to: number) =>
      checksEvery(storage, monitor, from, to, "up", 5 * minute);
    await record(friday + 9 * hour, friday + 18 * hour);
    // Friday's last run is judged after a grace of a fifth of the weekend.
    await record(friday + 30.5 * hour, friday + 30.5 * hour + 1);
    await record(monday + 9 * hour, monday + 18 * hour);
    const read: (number | undefined)[] = [];
    for (let weekday = 0; weekday < 5; weekday += 1) {
      const now = monday + (7 + weekday) * day + 9 * hour + 5 * minute;
      // biome-ignore lint/performance/noAwaitInLoops: one read after another
      const days = await readMonitorDays(storage, [monitor], { days: 14, now });
      read.push(
        days.get(monitor.id)?.find((each) => each.day === sunday)?.observedMs
      );
    }
    expect(read).toEqual([day, day, day, day, day]);
  });

  test("a window that covered the monitor is neither observed time nor downtime, and is named on its day", async () => {
    scratch = await scratchPages(today);
    const { at, storage } = scratch;
    const monitor = await storage.monitors.create(site);
    const web = await storage.components.create({
      description: undefined,
      monitorIds: [monitor.id],
      name: { ar: "الموقع" },
      status: "operational",
    });
    const window = await storage.maintenance.create({
      componentIds: [web.id],
      endsAt: noon,
      message: { ar: "نص" },
      startsAt: today + 10 * hour,
      title: { ar: "صيانة" },
    });
    at(today + 10 * hour);
    await storage.maintenance.advance(today + 10 * hour);
    await checksEveryMinute(storage, monitor, today, today + 10 * hour, "up");
    await checksEveryMinute(storage, monitor, today + 10 * hour, noon, "down");
    await storage.outages.open(monitor.id, today + 10 * hour, reasons.timeout);
    const days = await readMonitorDays(storage, [monitor], {
      days: 1,
      now: noon,
    });
    expect(days.get(monitor.id)).toEqual([
      {
        day: today,
        downtimeMs: 0,
        incidents: [],
        maintenance: [{ id: window.id, title: { ar: "صيانة" } }],
        observedMs: 10 * hour,
        responseMs: 120,
      },
    ]);
  });
});

describe("the bars' reads of history", () => {
  /** A repository whose every call adds one to `count`. */
  function counted<T extends object>(repository: T, count: { n: number }): T {
    return new Proxy(repository, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (typeof value !== "function") {
          return value;
        }
        return (...args: unknown[]) => {
          count.n += 1;
          return Reflect.apply(value, target, args);
        };
      },
    });
  }

  async function readsFor(monitorCount: number): Promise<number> {
    scratch = await scratchPages(today);
    const { storage } = scratch;
    const monitors = await Promise.all(
      Array.from({ length: monitorCount }, (_, index) =>
        storage.monitors.create({ ...site, name: `site ${index}` })
      )
    );
    for (const monitor of monitors) {
      // biome-ignore lint/performance/noAwaitInLoops: one monitor's checks after another, as the scheduler writes them
      await checksEveryMinute(storage, monitor, today, today + hour, "up");
      await storage.outages.open(monitor.id, today + hour, reasons.timeout);
    }
    const count = { n: 0 };
    await readMonitorDays(
      {
        ...storage,
        checks: counted(storage.checks, count),
        outages: counted(storage.outages, count),
      },
      monitors,
      { days: 30, now: noon }
    );
    await scratch.cleanup();
    scratch = undefined;
    return count.n;
  }

  test("are as many for ten monitors as for one: no round trip per monitor, which a remote database pays in full", async () => {
    const one = await readsFor(1);
    expect(await readsFor(10)).toBe(one);
  });

  test("read no row per check: today's checks of every monitor stay in the database, summed there", async () => {
    scratch = await scratchPages(today);
    const { storage } = scratch;
    const monitor = await storage.monitors.create(site);
    await checksEveryMinute(storage, monitor, today, noon, "up");
    const rowsRead: string[] = [];
    const perCheck = (name: string) => () => {
      rowsRead.push(name);
      return Promise.reject(new Error(`${name} reads a row per check`));
    };
    const days = await readMonitorDays(
      {
        ...storage,
        checks: {
          ...storage.checks,
          range: perCheck("range"),
          ranges: perCheck("ranges"),
          recent: perCheck("recent"),
          series: perCheck("series"),
        },
      },
      [monitor],
      { days: 1, now: noon }
    );
    expect(rowsRead).toEqual([]);
    expect(days.get(monitor.id)?.[0]).toMatchObject({
      observedMs: 12 * hour,
      responseMs: 120,
    });
  });
});

describe("a bar day as a document carries it", () => {
  test("it has its UTC date, its parts, its displayed uptime and nulls for what it lacks", () => {
    expect(
      dayView({
        day: today,
        downtimeMs: hour,
        incidents: [],
        maintenance: [{ id: "w1", title: { ar: "صيانة" } }],
        observedMs: 12 * hour,
        responseMs: 120,
      })
    ).toEqual({
      date: "2026-09-02",
      downtimeMs: hour,
      incidents: [],
      maintenance: [{ id: "w1", title: { ar: "صيانة" } }],
      observedMs: 12 * hour,
      responseMs: 120,
      uptime: { decimals: 2, percent: 91.66 },
    });
    expect(
      dayView({
        day: today,
        downtimeMs: 0,
        incidents: [],
        maintenance: [],
        observedMs: 0,
        responseMs: undefined,
      })
    ).toMatchObject({ responseMs: null, uptime: null });
  });
});
