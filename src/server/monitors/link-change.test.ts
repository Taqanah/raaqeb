import { afterEach, describe, expect, test } from "bun:test";
import { createComponent, editComponent } from "@/server/pages/components.ts";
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
import { runSql } from "@/server/storage/fixture.ts";
import type { Storage } from "@/server/storage/storage.ts";
import type { Span } from "@/shared/domain/uptime.ts";
import type { ComponentInput } from "@/shared/schemas/component.ts";
import { isReadable } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { everyFigure, record, shownOnPage } from "./fixture.ts";

let scratch: PagesScratch | undefined;

afterEach(async () => {
  await scratch?.cleanup();
  scratch = undefined;
});

const named = (ar: string, monitorIds: string[]): ComponentInput => ({
  description: undefined,
  monitorIds,
  name: { ar },
  status: "operational",
});

async function added(
  storage: Storage,
  name: string,
  monitorIds: string[]
): Promise<string> {
  const made = await createComponent(storage, named(name, monitorIds));
  must(made);
  return made.component.id;
}

/**
 * A day checked every minute, a window on one component and the monitor down through it, or for
 * `down`; the day is sealed, then its links change.
 */
async function sealedThenChanged(
  window: Span,
  {
    change = () => Promise.resolve(),
    down = window,
    hoursKept,
    linked,
    otherWindow,
  }: {
    readonly change?: (
      storage: Storage,
      ids: { monitor: string; under: string; other: string }
    ) => Promise<unknown>;
    readonly down?: Span;
    readonly hoursKept: boolean;
    /** A window on the component the monitor is not linked to. */
    readonly otherWindow?: Span;
    /** Whether the monitor was linked to the window's component while it ran. */
    readonly linked: boolean;
  }
) {
  scratch = await scratchPages(d0);
  const { at, storage } = scratch;
  const { id } = await storage.monitors.create({
    ...site,
    intervalMs: minute,
  });
  const under = await added(storage, "تحت الصيانة", linked ? [id] : []);
  const other = await added(storage, "آخر", []);
  for (const [componentId, span] of [
    [under, window],
    [other, otherWindow],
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
  // Each window starts, then ends.
  await storage.maintenance.advance(d0 + day);
  await storage.maintenance.advance(d0 + day);
  // As an upgrade leaves a window that ran before it.
  await runSql(scratch.location, "DELETE FROM maintenance_covers");
  if (down.from < down.to) {
    await storage.outages.open(id, down.from, reasons.timeout);
    await storage.outages.close(id, down.to);
  }
  await record(
    storage,
    id,
    Array.from({ length: 1440 }, (_, index) => d0 + index * minute),
    (time) => time >= down.from && time < down.to
  );
  const now = d0 + day + hour;
  at(now);
  await sealClosedDays(storage, {
    cutoff: d0 + day,
    isStopped: () => false,
    monitors: (await storage.monitors.list()).filter(isReadable),
    now,
    timeZone: "UTC",
  });
  const pageId = await shownOnPage(storage, [id]);
  const read = () => everyFigure({ id, pageId, storage }, now);
  if (!hoursKept) {
    // The raw checks and the hours are deleted before the day.
    await storage.checks.purge(id, {
      daily: d0,
      hourly: d0 + day,
      raw: d0 + day,
    });
  }
  const before = await read();
  await change(storage, { monitor: id, other, under });
  return { after: await read(), before };
}

const windows: [string, Span][] = [
  ["of whole hours", { from: d0 + 2 * hour, to: d0 + 4 * hour }],
  ["over parts of hours", { from: d0 + 2.5 * hour, to: d0 + 3.5 * hour }],
];

describe("a sealed day whose monitor's links change after it, its window from before the upgrade", () => {
  for (const [title, window] of windows) {
    const length = window.to - window.from;
    for (const hoursKept of [true, false]) {
      const kept = hoursKept ? "its hours kept" : "its hours deleted";

      test(`unlinked after a window ${title}, ${kept}: the window is still no downtime`, async () => {
        const { after, before } = await sealedThenChanged(window, {
          change: (storage, { under }) =>
            editComponent(storage, under, named("تحت الصيانة", [])),
          hoursKept,
          linked: true,
        });
        expect(after).toEqual(before);
        expect(after).toMatchObject({
          adminBar: { downtimeMs: 0, observedMs: day - length },
          outages: 0,
          report: { downtimeMs: 0, observedMs: day - length },
        });
      });

      test(`linked after a window ${title}, ${kept}: the downtime stays`, async () => {
        const { after, before } = await sealedThenChanged(window, {
          change: (storage, { monitor, under }) =>
            editComponent(storage, under, named("تحت الصيانة", [monitor])),
          hoursKept,
          linked: false,
        });
        expect(after).toEqual(before);
        expect(after).toMatchObject({
          adminBar: { downtimeMs: length, observedMs: day },
          outages: 1,
          report: { downtimeMs: length, observedMs: day },
        });
      });
    }

    test(`moved to another component after a window ${title}: nothing changes`, async () => {
      const { after, before } = await sealedThenChanged(window, {
        change: async (storage, { monitor, other, under }) => {
          await editComponent(storage, under, named("تحت الصيانة", []));
          await editComponent(storage, other, named("آخر", [monitor]));
        },
        hoursKept: true,
        linked: true,
      });
      expect(after).toEqual(before);
    });
  }
});

describe("a sealed day beside a window on a component the monitor was never linked to", () => {
  const at = (from: number, to: number): Span => ({
    from: d0 + from * hour,
    to: d0 + to * hour,
  });
  const never = at(0, 0);

  test.each([
    ["one that follows its own in the same hour", at(2, 2.5), at(2.5, 3), true],
    ["one as long as its own", at(2, 3), at(5, 6), true],
    ["one as long as its own, its hours deleted", at(2, 3), at(5, 6), false],
  ] as const)(
    "down through %s: it is downtime",
    async (_title, window, otherWindow, hoursKept) => {
      const { after } = await sealedThenChanged(window, {
        down: otherWindow,
        hoursKept,
        linked: true,
        otherWindow,
      });
      const length = window.to - window.from;
      const expected = { downtimeMs: length, observedMs: day - length };
      expect(after).toMatchObject({
        adminBar: expected,
        maintenanceMs: length,
        outages: 1,
        publicBar: expected,
        report: expected,
      });
    }
  );

  test("never down, the two windows as long: its own alone is maintenance", async () => {
    const { after } = await sealedThenChanged(at(2, 3), {
      down: never,
      hoursKept: true,
      linked: true,
      otherWindow: at(5, 6),
    });
    expect(after).toMatchObject({
      maintenanceMs: hour,
      outages: 0,
      report: { downtimeMs: 0, observedMs: 23 * hour },
    });
  });
});

describe("a sealed day of a window that runs on past it, and through the upgrade", () => {
  const window = { from: d0 + 22.5 * hour, to: d0 + 28 * hour };
  const down = { from: window.from, to: d0 + day };

  for (const hoursKept of [true, false]) {
    const kept = hoursKept ? "its hours kept" : "its hours deleted";

    for (const linked of [true, false]) {
      test(`a monitor ${linked ? "unlinked" : "linked"} while it still runs, ${kept}: the sealed day stays`, async () => {
        const { after, before } = await sealedThenChanged(window, {
          change: async (storage, { monitor, under }) => {
            must(
              await editComponent(
                storage,
                under,
                named("تحت الصيانة", linked ? [] : [monitor])
              )
            );
            await storage.maintenance.advance(window.to);
          },
          down,
          hoursKept,
          linked,
        });
        expect(after).toEqual(before);
        expect(after.report.downtimeMs).toBe(linked ? 0 : 1.5 * hour);
      });
    }
  }
});
