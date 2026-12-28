import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { exportInstall } from "@/server/export/export.ts";
import { type Install, targetInstall } from "@/server/export/fixture.ts";
import { importInstall } from "@/server/export/import.ts";
import { editWindow, endWindow } from "@/server/maintenance/maintenance.ts";
import {
  createComponent,
  deleteComponent,
  editComponent,
  readComponentDays,
} from "@/server/pages/components.ts";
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
import { sealClosedDays } from "@/server/scheduler/sealing.ts";
import type { Storage } from "@/server/storage/storage.ts";
import type { Span } from "@/shared/domain/uptime.ts";
import type { Component, ComponentInput } from "@/shared/schemas/component.ts";
import { isReadable } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { everyFigure, record, shownOnPage } from "./fixture.ts";

let scratches: (PagesScratch | Install)[] = [];

afterEach(async () => {
  for (const each of scratches.splice(0)) {
    // biome-ignore lint/performance/noAwaitInLoops: one install after another
    await each.cleanup();
  }
  scratches = [];
});

/** A part of the day, in hours. */
const at = (from: number, to: number): Span => ({
  from: d0 + from * hour,
  to: d0 + to * hour,
});

interface Life {
  /** What the operator does to the links, and at what hour; past 24 the day is sealed by then. */
  readonly change?: {
    readonly at: number;
    readonly does: (storage: Storage, ids: Ids) => Promise<unknown>;
  };
  readonly down: Span;
  /** The components the monitor is linked to from the start. */
  readonly linked: readonly ("x" | "y")[];
  /** When no check ran. */
  readonly silent?: Span;
  readonly x: Span;
  readonly y?: Span;
}

interface Ids {
  readonly monitor: string;
  readonly x: string;
  readonly y: string;
}

const component = (name: string, monitorIds: string[]): ComponentInput => ({
  description: undefined,
  monitorIds,
  name: { ar: name },
  status: "operational",
});

const links = (id: "x" | "y", linked: boolean) => ({
  does: (storage: Storage, ids: Ids) =>
    editComponent(storage, ids[id], component(id, linked ? [ids.monitor] : [])),
});

const seal = async (storage: Storage, now: number) =>
  sealClosedDays(storage, {
    cutoff: d0 + day,
    isStopped: () => false,
    monitors: (await storage.monitors.list()).filter(isReadable),
    now,
    timeZone: "UTC",
  });

/** One day of a monitor checked every minute, with a window on X and maybe one on Y: its figures at 10:00, once it is sealed, and once its hours are deleted. */
async function lived({ change, down, linked, silent, x, y }: Life) {
  const scratch = await scratchPages(d0);
  scratches.push(scratch);
  const { storage } = scratch;
  const { id } = await storage.monitors.create({ ...site, intervalMs: minute });
  const made = async (name: "x" | "y") => {
    const result = await createComponent(
      storage,
      component(name, linked.includes(name) ? [id] : [])
    );
    must(result);
    return result.component.id;
  };
  const ids: Ids = { monitor: id, x: await made("x"), y: await made("y") };
  const pageId = await shownOnPage(storage, [id]);
  for (const [componentId, span] of [
    [ids.x, x],
    [ids.y, y],
  ] as const) {
    if (span) {
      // biome-ignore lint/performance/noAwaitInLoops: one window after another
      await storage.maintenance.create({
        componentIds: [componentId],
        endsAt: span.to,
        message: { ar: "ترقية" },
        startsAt: span.from,
        title: { ar: "ترقية" },
      });
    }
  }
  const checked = (from: number, to: number) =>
    record(
      storage,
      id,
      Array.from({ length: (to - from) * 60 }, (_, index) => {
        const time = d0 + from * hour + index * minute;
        return silent && time >= silent.from && time < silent.to ? [] : [time];
      }).flat(),
      (time) => time >= down.from && time < down.to
    );
  const read = (now: number) => everyFigure({ id, pageId, storage }, now);
  const readings: Awaited<ReturnType<typeof read>>[] = [];
  const events: [number, () => Promise<unknown>][] = [
    ...[x, ...(y ? [y] : [])].flatMap(({ from, to }) =>
      [from, to].map((time): [number, () => Promise<unknown>] => [
        time,
        () => storage.maintenance.advance(time),
      ])
    ),
    [
      d0 + 10 * hour,
      async () => {
        await storage.outages.open(id, down.from, reasons.timeout);
        await storage.outages.close(id, down.to);
        await checked(0, 10);
        readings.push(await read(d0 + 10 * hour));
      },
    ],
    [
      d0 + 24.5 * hour,
      async () => {
        await checked(10, 24);
        await seal(storage, d0 + 24.5 * hour);
      },
    ],
    [
      d0 + 26 * hour,
      async () => {
        readings.push(await read(d0 + 26 * hour));
        await storage.checks.purge(id, {
          daily: d0,
          hourly: d0 + day,
          raw: d0 + day,
        });
        readings.push(await read(d0 + 26 * hour));
      },
    ],
    ...(change
      ? [
          [d0 + change.at * hour, () => change.does(storage, ids)] as [
            number,
            () => Promise<unknown>,
          ],
        ]
      : []),
  ];
  for (const [time, run] of events.toSorted(([a], [b]) => a - b)) {
    scratch.at(time);
    // biome-ignore lint/performance/noAwaitInLoops: the day passes
    await run();
  }
  const [open, sealed, daily] = readings;
  if (!(open && sealed && daily)) {
    throw new Error("the day was not read three times");
  }
  return { id, pageId, readings: { daily, open, sealed }, storage };
}

/** What each reading shows of these hours, on the monitor's bar, its page's bar and its report. */
const shows = (hours: {
  readonly downtime: number;
  readonly maintenance: number;
  readonly outages: number;
}) => {
  const downtimeMs = hours.downtime * hour;
  const reading = {
    adminBar: { downtimeMs },
    maintenanceMs: hours.maintenance * hour,
    outages: hours.outages,
    publicBar: { downtimeMs },
    report: { downtimeMs },
  };
  return { daily: reading, open: reading, sealed: reading };
};

const removed = (storage: Storage, ids: Ids) => deleteComponent(storage, ids.x);

describe("a day a maintenance window ran on, its monitor's links changed after it", () => {
  const cases: [string, Life, Parameters<typeof shows>[0]][] = [
    [
      "unlinked that day: no downtime",
      {
        change: { at: 9, ...links("x", false) },
        down: at(2, 4),
        linked: ["x"],
        x: at(2, 4),
      },
      { downtime: 0, maintenance: 2, outages: 0 },
    ],
    [
      "linked that day: the downtime stays",
      {
        change: { at: 9, ...links("x", true) },
        down: at(2, 4),
        linked: [],
        x: at(2, 4),
      },
      { downtime: 2, maintenance: 0, outages: 1 },
    ],
    [
      "its component deleted that day: no downtime",
      {
        change: { at: 9, does: removed },
        down: at(2, 4),
        linked: ["x"],
        x: at(2, 4),
      },
      { downtime: 0, maintenance: 2, outages: 0 },
    ],
    [
      "its component deleted once the day is sealed: no downtime",
      {
        change: { at: 25, does: removed },
        down: at(2, 4),
        linked: ["x"],
        x: at(2, 4),
      },
      { downtime: 0, maintenance: 2, outages: 0 },
    ],
    [
      "unlinked, its checks stopped in the window's hour too: no downtime",
      {
        change: { at: 25, ...links("x", false) },
        down: at(2, 2.5),
        linked: ["x"],
        silent: at(2.6, 2.9),
        x: at(2, 2.5),
      },
      { downtime: 0, maintenance: 0.5, outages: 0 },
    ],
    [
      "unlinked, another component's window as long in the hour: no downtime",
      {
        change: { at: 25, ...links("x", false) },
        down: at(2, 2.5),
        linked: ["x"],
        x: at(2, 2.5),
        y: at(2.5, 3),
      },
      { downtime: 0, maintenance: 0.5, outages: 0 },
    ],
    [
      "taken off one of two components with a window in the hour: no downtime",
      {
        change: { at: 25, ...links("y", false) },
        down: at(2, 3),
        linked: ["x", "y"],
        x: at(2, 2.5),
        y: at(2.5, 3),
      },
      { downtime: 0, maintenance: 1, outages: 0 },
    ],
  ];

  for (const [title, life, hours] of cases) {
    test(title, async () => {
      const { change: _, ...unchanged } = life;
      const [changed, twin] = [await lived(life), await lived(unchanged)];
      expect(changed.readings).toMatchObject(shows(hours));
      // Every other figure too is the one of an install whose links never changed.
      expect(changed.readings).toEqual(twin.readings);
    });
  }
});

describe("a monitor's link changed while a maintenance window runs", () => {
  test("linked halfway: covered from then on", async () => {
    const { readings } = await lived({
      change: { at: 3, ...links("x", true) },
      down: at(2, 4),
      linked: [],
      x: at(2, 4),
    });
    expect(readings).toMatchObject(
      shows({ downtime: 1, maintenance: 1, outages: 1 })
    );
  });

  test("unlinked halfway: covered until then", async () => {
    const { readings } = await lived({
      change: { at: 3, ...links("x", false) },
      down: at(2, 4),
      linked: ["x"],
      x: at(2, 4),
    });
    expect(readings).toMatchObject(
      shows({ downtime: 1, maintenance: 1, outages: 1 })
    );
  });

  test("a component deleted halfway: its monitor is covered until then", async () => {
    const { readings } = await lived({
      change: { at: 3, does: removed },
      down: at(2, 4),
      linked: ["x"],
      x: at(2, 4),
    });
    expect(readings).toMatchObject(
      shows({ downtime: 1, maintenance: 1, outages: 1 })
    );
  });
});

describe("a link changed at the moment its maintenance window starts", () => {
  test("a monitor linked as the window starts: covered from its start", async () => {
    const scratch = await scratchPages(d0);
    scratches.push(scratch);
    const { storage } = scratch;
    for (let round = 0; round < 5; round += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one race after another
      const { id } = await storage.monitors.create(site);
      const made = await createComponent(storage, component("x", []));
      must(made);
      const window = await storage.maintenance.create({
        componentIds: [made.component.id],
        endsAt: d0 + hour,
        message: { ar: "ترقية" },
        startsAt: d0,
        title: { ar: "ترقية" },
      });
      await Promise.all([
        storage.maintenance.advance(d0),
        editComponent(storage, made.component.id, component("x", [id])),
      ]);
      const covers = await storage.maintenance.covers(0);
      expect(
        covers.find(({ windowId }) => windowId === window.id)?.spans
      ).toEqual([{ from: d0, monitorIds: [id], to: d0 + hour }]);
    }
  });
});

describe("a maintenance window whose end moved while it ran", () => {
  const running = async (storage: Storage) => {
    const [window] = await storage.maintenance.unfinished();
    if (!window) {
      throw new Error("no window is in progress");
    }
    return window;
  };

  test("ended early: covered until then", async () => {
    const { readings } = await lived({
      change: {
        at: 3,
        does: async (storage) =>
          endWindow(storage, (await running(storage)).id, d0 + 3 * hour),
      },
      down: at(2, 4),
      linked: ["x"],
      x: at(2, 4),
    });
    expect(readings).toMatchObject(
      shows({ downtime: 1, maintenance: 1, outages: 1 })
    );
  });

  test("made longer: covered to its new end", async () => {
    const { readings } = await lived({
      change: {
        at: 3,
        does: async (storage) => {
          const { id, message, title } = await running(storage);
          must(
            await editWindow(
              storage,
              id,
              { endsAt: d0 + 5 * hour, message, title },
              d0 + 3 * hour
            )
          );
        },
      },
      down: at(2, 5),
      linked: ["x"],
      x: at(2, 4),
    });
    expect(readings).toMatchObject(
      shows({ downtime: 0, maintenance: 3, outages: 0 })
    );
  });
});

describe("an install whose links changed after a window, moved by an export", () => {
  test.each([
    ["unlinked", { change: { at: 9, ...links("x", false) }, linked: ["x"] }, 0],
    [
      "whose component was deleted",
      { change: { at: 9, does: removed }, linked: ["x"] },
      0,
    ],
    ["linked", { change: { at: 9, ...links("x", true) }, linked: [] }, 2],
  ] as const)(
    "a monitor %s that day: the new install seals the day as the old one did",
    async (_title, life, downtime) => {
      const old = await lived({ ...life, down: at(2, 4), x: at(2, 4) });
      // The checks as they were, so that the import seals the day again.
      await record(
        old.storage,
        old.id,
        Array.from({ length: 1440 }, (_each, index) => d0 + index * minute),
        (time) => time >= at(2, 4).from && time < at(2, 4).to
      );
      const now = d0 + 26 * hour;
      const started = await exportInstall(
        old.storage,
        await scratchInstallKey(),
        "full",
        now
      );
      must(started);
      const target = await targetInstall();
      scratches.push(target);
      target.at(now);
      must(await importInstall(target.storage, target.key, started.body, now));
      const moved = await everyFigure(
        { id: old.id, pageId: old.pageId, storage: target.storage },
        now
      );
      expect(moved).toEqual(old.readings.sealed);
      expect(await target.storage.maintenance.covers(0)).toEqual(
        await old.storage.maintenance.covers(0)
      );
      expect(moved.report.downtimeMs).toBe(downtime * hour);
    }
  );
});

describe("a maintenance window that started and ended while Raaqeb was stopped", () => {
  test("a monitor linked to its component: covered from its start to its end", async () => {
    const scratch = await scratchPages(d0);
    scratches.push(scratch);
    const { storage } = scratch;
    const { id } = await storage.monitors.create(site);
    const x = await createComponent(storage, component("x", [id]));
    must(x);
    await storage.maintenance.create({
      componentIds: [x.component.id],
      endsAt: d0 + 4 * hour,
      message: { ar: "ترقية" },
      startsAt: d0 + 2 * hour,
      title: { ar: "ترقية" },
    });
    const moved = await storage.maintenance.advance(d0 + 6 * hour);
    expect(moved.map(({ stage }) => stage)).toEqual(["completed"]);
    const [cover] = await storage.maintenance.covers(0);
    expect(cover?.spans).toEqual([{ ...at(2, 4), monitorIds: [id] }]);
  });
});

describe("a clock set back after a maintenance window ended", () => {
  test.each([
    [
      "renamed",
      (storage: Storage, ids: Ids) =>
        editComponent(storage, ids.x, component("renamed", [ids.monitor])),
    ],
    [
      "deleted, then another renamed",
      async (storage: Storage, ids: Ids) => {
        await deleteComponent(storage, ids.x);
        return await editComponent(storage, ids.y, component("renamed", []));
      },
    ],
  ])(
    "a component %s: its window covered as much as before",
    async (_title, does) => {
      const scratch = await scratchPages(d0);
      scratches.push(scratch);
      const { storage } = scratch;
      const { id } = await storage.monitors.create(site);
      const x = await createComponent(storage, component("x", [id]));
      must(x);
      const y = await createComponent(storage, component("y", []));
      must(y);
      await storage.maintenance.create({
        componentIds: [x.component.id],
        endsAt: d0 + 4 * hour,
        message: { ar: "ترقية" },
        startsAt: d0 + 2 * hour,
        title: { ar: "ترقية" },
      });
      await storage.maintenance.advance(d0 + 2 * hour);
      await storage.maintenance.advance(d0 + 4 * hour);
      const covers = await storage.maintenance.covers(0);
      expect(covers[0]?.spans).toEqual([{ ...at(2, 4), monitorIds: [id] }]);
      scratch.at(d0 + 3 * hour);
      must(
        await does(storage, {
          monitor: id,
          x: x.component.id,
          y: y.component.id,
        })
      );
      expect(await storage.maintenance.covers(0)).toEqual(covers);
    }
  );
});

describe("the covers kept of a year of nightly windows", () => {
  test("a page of many components reads those of its own days, once", async () => {
    const scratch = await scratchPages(d0 - 365 * day);
    scratches.push(scratch);
    const { storage } = scratch;
    const { id } = await storage.monitors.create(site);
    const components: Component[] = [];
    for (let index = 0; index < 10; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one component after another
      const made = await createComponent(storage, component(`c${index}`, [id]));
      must(made);
      components.push(made.component);
    }
    for (let night = 365; night > 0; night -= 1) {
      const from = d0 - night * day;
      // biome-ignore lint/performance/noAwaitInLoops: one night after another
      await storage.transfer.writeCover({
        endsAt: from + hour,
        spans: [{ from, monitorIds: [id], to: from + hour }],
        windowId: `night ${night}`,
      });
    }
    const covers = spyOn(storage.maintenance, "covers");
    await readComponentDays(
      storage,
      components,
      { days: 90, now: d0 + hour },
      await storage.monitors.list()
    );
    expect(covers).toHaveBeenCalledTimes(1);
    // The 89 nights before today.
    expect(await covers.mock.results[0]?.value).toHaveLength(89);
  });
});
