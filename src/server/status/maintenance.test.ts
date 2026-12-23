import { describe, expect, test } from "bun:test";
import { type Span, without } from "@/shared/domain/uptime.ts";
import type { MaintenanceStage } from "@/shared/schemas/maintenance.ts";
import {
  type ComponentLinks,
  coveredMonitors,
  coveredSpans,
  coveredWhenSealed,
  maintenanceSpans,
  nextEdge,
  reachOf,
  underMaintenance,
  type WindowReach,
} from "./maintenance.ts";
import { unionLength } from "./uptime.ts";

const hour = 3_600_000;
const t0 = Date.UTC(2026, 8, 26, 10);

function window(
  stage: MaintenanceStage,
  componentIds: readonly string[],
  startsAt: number,
  endsAt: number
): WindowReach {
  return {
    componentIds,
    endsAt,
    id: `${componentIds.join()} ${startsAt}`,
    stage,
    startsAt,
  };
}

const links: readonly ComponentLinks[] = [
  { id: "web", monitorIds: ["site", "shared"] },
  { id: "api", monitorIds: ["shared", "gateway"] },
  { id: "docs", monitorIds: [] },
];

describe("the components under maintenance", () => {
  test("a window in progress puts every component it affects under maintenance", () => {
    expect(
      underMaintenance([window("in_progress", ["web", "docs"], t0, t0 + hour)])
    ).toEqual(new Set(["web", "docs"]));
  });

  test("a scheduled or completed window puts none under maintenance", () => {
    expect(
      underMaintenance([
        window("scheduled", ["web"], t0 + hour, t0 + 2 * hour),
        window("completed", ["api"], t0 - 2 * hour, t0 - hour),
      ])
    ).toEqual(new Set());
  });
});

describe("the monitors a window covers", () => {
  test("a window in progress covers every monitor linked to one of its components, whatever their other components show", () => {
    expect(
      coveredMonitors([window("in_progress", ["web"], t0, t0 + hour)], links)
    ).toEqual(new Set(["site", "shared"]));
  });

  test("a component linked to nothing covers no monitor", () => {
    expect(
      coveredMonitors([window("in_progress", ["docs"], t0, t0 + hour)], links)
    ).toEqual(new Set());
  });

  test("a window not in progress covers nothing", () => {
    expect(
      coveredMonitors(
        [
          window("scheduled", ["web"], t0 + hour, t0 + 2 * hour),
          window("completed", ["api"], t0 - 2 * hour, t0 - hour),
        ],
        links
      )
    ).toEqual(new Set());
  });
});

describe("the time a window held its components and covered its monitors", () => {
  const windows = [
    window("completed", ["web"], t0 - 5 * hour, t0 - 4 * hour),
    window("in_progress", ["web", "docs"], t0 - hour, t0 + hour),
    window("scheduled", ["api"], t0 + 2 * hour, t0 + 3 * hour),
  ];

  test("a started window holds each of its components from its start to its end, or to now while in progress", () => {
    const spans = maintenanceSpans(windows, t0);
    expect(spans.get("web")).toEqual([
      { from: t0 - 5 * hour, to: t0 - 4 * hour },
      { from: t0 - hour, to: t0 },
    ]);
    expect(spans.get("docs")).toEqual([{ from: t0 - hour, to: t0 }]);
  });

  test("a scheduled window holds nothing yet", () => {
    expect(maintenanceSpans(windows, t0).has("api")).toBe(false);
  });

  test("a monitor is covered for the spans of every window on a component linked to it, through the links as they are now", () => {
    const spans = coveredSpans(windows, links, t0);
    expect(spans.get("site")).toEqual([
      { from: t0 - 5 * hour, to: t0 - 4 * hour },
      { from: t0 - hour, to: t0 },
    ]);
    expect(spans.get("shared")).toEqual([
      { from: t0 - 5 * hour, to: t0 - 4 * hour },
      { from: t0 - hour, to: t0 },
    ]);
    expect(spans.has("gateway")).toBe(false);
  });

  test("a window whose end has passed while it is still in progress holds nothing past its end", () => {
    const late = [window("in_progress", ["web"], t0 - 2 * hour, t0 - hour)];
    expect(maintenanceSpans(late, t0).get("web")).toEqual([
      { from: t0 - 2 * hour, to: t0 - hour },
    ]);
  });
});

describe("the spans a monitor was covered on a sealed day, of a window nothing was kept of", () => {
  const day = Date.UTC(2026, 8, 25);
  /** The reach of one completed window on a component the monitor is linked to now, or not. */
  const reach = ({ from, to }: Span, isLinked = true) =>
    reachOf(
      {
        covers: [],
        links: [{ id: "web", monitorIds: isLinked ? ["site"] : [] }],
        windows: [window("completed", ["web"], from, to)],
      },
      t0
    );
  const span = { from: day + 2.5 * hour, to: day + 3.5 * hour };
  /** How long it was covered, by whether it is linked now, on a day whose two hours were observed for this long. */
  const read = (observed: number, isLinked: boolean) =>
    unionLength(
      coveredWhenSealed({
        days: [{ at: day, observedMs: 22 * hour + 2 * observed }],
        hours: [2, 3].map((index) => ({
          at: day + index * hour,
          observedMs: observed,
        })),
        monitorId: "site",
        now: t0,
        reach: reach(span, isLinked),
      })
    );

  test("hours short by exactly the window are covered and by less are not, whatever the links now", () => {
    for (const isLinked of [true, false]) {
      expect(read(hour / 2, isLinked)).toBe(hour);
      expect(read(hour, isLinked)).toBe(0);
      expect(read(hour / 2 + 1, isLinked)).toBe(0);
    }
  });

  test("hours short by more, as where the checks stopped too: the links now stand", () => {
    expect(read(hour / 4, true)).toBe(hour);
    expect(read(hour / 4, false)).toBe(0);
  });

  test("an hour of the window with no check at all: the links now stand", () => {
    const long = { from: day + 2 * hour, to: day + 4.5 * hour };
    const spans = coveredWhenSealed({
      days: [{ at: day, observedMs: 21.5 * hour }],
      hours: [
        { at: day + 2 * hour, observedMs: 0 },
        { at: day + 4 * hour, observedMs: hour / 2 },
      ],
      monitorId: "site",
      now: t0,
      reach: reach(long),
    });
    expect(without([long], spans)).toEqual([]);
  });

  test("a day not sealed yet: the links now stand", () => {
    const today = { from: day + 26 * hour, to: day + 27 * hour };
    expect(
      coveredWhenSealed({
        days: [{ at: day, observedMs: 24 * hour }],
        hours: [],
        monitorId: "site",
        now: t0,
        reach: reach(today),
      })
    ).toEqual([today]);
  });
});

describe("a window whose cover was kept, beside one nothing was kept of", () => {
  const day = Date.UTC(2026, 8, 25);
  const at = (from: number, to: number) => ({
    from: day + from * hour,
    to: day + to * hour,
  });

  test("each on its own component in one hour of a sealed day: both leave the hour", () => {
    const before = window("completed", ["api"], at(2, 2.5).from, at(2, 2.5).to);
    const after = window("completed", ["web"], at(2.5, 3).from, at(2.5, 3).to);
    const reach = reachOf(
      {
        covers: [
          {
            endsAt: after.endsAt,
            spans: [{ ...at(2.5, 3), monitorIds: ["site"] }],
            windowId: after.id,
          },
        ],
        // Linked to neither now.
        links: [],
        windows: [before, after],
      },
      t0
    );
    const spans = coveredWhenSealed({
      days: [{ at: day, observedMs: 23 * hour }],
      hours: [{ at: day + 2 * hour, observedMs: 0 }],
      monitorId: "site",
      now: t0,
      reach,
    });
    expect(without([at(2, 3)], spans)).toEqual([]);
    expect(unionLength(spans)).toBe(hour);
  });
});

describe("when the scheduler next moves a window", () => {
  test("the soonest start of a scheduled window or end of one in progress", () => {
    expect(
      nextEdge([
        window("scheduled", ["web"], t0 + 3 * hour, t0 + 4 * hour),
        window("in_progress", ["api"], t0 - hour, t0 + 2 * hour),
        window("scheduled", ["docs"], t0 + hour, t0 + 5 * hour),
      ])
    ).toBe(t0 + hour);
    expect(
      nextEdge([window("in_progress", ["api"], t0 - hour, t0 + 2 * hour)])
    ).toBe(t0 + 2 * hour);
  });

  test("nothing when every window has completed", () => {
    expect(
      nextEdge([window("completed", ["web"], t0 - 2 * hour, t0 - hour)])
    ).toBeUndefined();
    expect(nextEdge([])).toBeUndefined();
  });
});

describe("edges of a window's reach", () => {
  test("a monitor linked to two components under two windows is covered for both, in start order", () => {
    const spans = coveredSpans(
      [
        window("completed", ["api"], t0 - 2 * hour, t0 - hour),
        window("completed", ["web"], t0 - 5 * hour, t0 - 4 * hour),
      ],
      links,
      t0
    );
    expect(spans.get("shared")).toEqual([
      { from: t0 - 5 * hour, to: t0 - 4 * hour },
      { from: t0 - 2 * hour, to: t0 - hour },
    ]);
  });

  test("a window that has not reached its start holds nothing, whatever its stage says", () => {
    expect(
      maintenanceSpans(
        [window("in_progress", ["web"], t0 + hour, t0 + 2 * hour)],
        t0
      ).has("web")
    ).toBe(false);
  });
});

describe("a window's reach follows its stage", () => {
  test("a scheduled window whose start has passed holds nothing until the scheduler starts it", () => {
    const due = [window("scheduled", ["web"], t0 - hour, t0 + hour)];
    expect(maintenanceSpans(due, t0).has("web")).toBe(false);
    expect(coveredMonitors(due, links)).toEqual(new Set());
  });
});
