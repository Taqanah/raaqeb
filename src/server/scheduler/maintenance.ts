/**
 * The maintenance pass (CONTEXT.md "Maintenance window"): on
 * the scheduler's tick it moves each window whose time has come, scheduled
 * to in progress at its start and to completed at its end, straight to
 * completed when both passed while Raaqeb was stopped, through the
 * repository's guarded write, so each move happens once however ticks and
 * restarts race it. It learns of the edges by
 * reading the unfinished windows and the component links whenever the
 * operator moved the change counter, which every window write does, and
 * keeps the next edge in memory, so a tick before it costs no query. A
 * tick that moved windows bumps the counter once and hands each on (a log
 * line, and maintenance started or completed to its subscribers). It
 * schedules each series' occurrences a week before they start, through the
 * repository's write guarded on how far the series was scheduled, with no
 * notice: a series announces itself when it is created. The pass answers which monitors
 * are covered now, and hands on the monitors a completed window left
 * uncovered, for the down notification sent then.
 */

import { error as logError, reasonOf } from "@/server/log.ts";
import {
  type ComponentLinks,
  coveredMonitors,
  coveredSpans,
  nextEdge,
} from "@/server/status/maintenance.ts";
import {
  ComponentShapeError,
  type ComponentsRepository,
} from "@/server/storage/components.ts";
import {
  type MaintenanceRepository,
  MaintenanceShapeError,
} from "@/server/storage/maintenance.ts";
import {
  nextOccurrenceStart,
  occurrencesBetween,
  scheduledUntilAt,
  seriesLeadMs,
} from "@/shared/domain/series.ts";
import type {
  MaintenanceSeries,
  MaintenanceWindow,
} from "@/shared/schemas/maintenance.ts";

/** What the pass needs of storage; the storage module satisfies it. */
export interface MaintenancePassStorage {
  readonly components: Pick<ComponentsRepository, "list">;
  readonly maintenance: Pick<
    MaintenanceRepository,
    "advance" | "extendSeries" | "listSeries" | "since" | "unfinished"
  >;
}

export interface MaintenancePassOptions {
  /** Moves the change counter once for the windows one tick moved. */
  readonly bump: () => Promise<void>;
  /** Whether the scheduler has stopped; the pass moves nothing more. */
  readonly isStopped: () => boolean;
  /** Called with each window the pass moved, in its new stage. */
  readonly onMoved?: (window: MaintenanceWindow) => void;
  /** Called with the monitors that windows completing left uncovered, after the counter moved, and since when each was covered without a break; one is missing when that could not be read. */
  readonly onUncovered: (
    monitorIds: readonly string[],
    now: number,
    since: ReadonlyMap<string, number>
  ) => Promise<void>;
}

export interface MaintenancePass {
  /** Whether a window in progress covers the monitor now. */
  covers: (monitorId: string) => boolean;
  /** Resolves once no move is under way; stop waits on it, so a move's bump and notifications land before the storage closes. */
  idle: () => Promise<void>;
  /** Reads the unfinished windows, the series and the component links again; answers whether the read is settled. A window this version cannot read is logged and the windows stay as they were; any other failure answers false, to be tried again. */
  read: () => Promise<boolean>;
  /** On the tick: once the next edge has come, moves the windows due, and once a series' next occurrence is a week away, schedules it. Never throws; a failure is logged and tried again at the next tick. */
  run: (now: number) => Promise<void>;
}

/** When a series' next occurrence it has yet to schedule is a week away. */
function dueAt(series: MaintenanceSeries): number {
  return (
    nextOccurrenceStart(series.recurrence, series.scheduledUntil) - seriesLeadMs
  );
}

export function createMaintenancePass(
  storage: MaintenancePassStorage,
  options: MaintenancePassOptions
): MaintenancePass {
  /** The windows as last read, with the moves since. */
  let windows: readonly MaintenanceWindow[] = [];
  let components: readonly ComponentLinks[] = [];
  let covered: ReadonlySet<string> = new Set();
  let edge: number | undefined;
  /** The series as last read, and when the soonest of their next occurrences is a week away. */
  let series: readonly MaintenanceSeries[] = [];
  let seriesEdge: number | undefined;
  /** The move under way, which stop waits for. */
  let moving: Promise<void> | undefined;

  function know(next: readonly MaintenanceWindow[]): ReadonlySet<string> {
    windows = next;
    edge = nextEdge(windows);
    return coveredMonitors(windows, components);
  }

  async function read(): Promise<boolean> {
    try {
      const [unfinished, links, repeating] = await Promise.all([
        storage.maintenance.unfinished(),
        storage.components.list(),
        storage.maintenance.listSeries(),
      ]);
      components = links;
      covered = know(unfinished);
      series = repeating;
      seriesEdge =
        repeating.length === 0 ? undefined : Math.min(...repeating.map(dueAt));
      return true;
    } catch (error) {
      logError(
        `the scheduler keeps its maintenance windows as they were: ${reasonOf(error)}`
      );
      // A window or component this version cannot read stays so until the operator acts, which moves the counter.
      return (
        error instanceof MaintenanceShapeError ||
        error instanceof ComponentShapeError
      );
    }
  }

  /** Schedules the occurrences a week away of each series due, reads again, then moves the counter. */
  async function schedule(now: number): Promise<void> {
    const until = scheduledUntilAt(now);
    let scheduled = 0;
    try {
      for (const each of series.filter((one) => dueAt(one) <= now)) {
        // An occurrence that started while Raaqeb was stopped is past; it is not scheduled.
        const from = Math.max(each.scheduledUntil, now);
        // biome-ignore lint/performance/noAwaitInLoops: one series' write after another
        const added = await storage.maintenance.extendSeries(
          each.id,
          each.scheduledUntil,
          occurrencesBetween(each.recurrence, from, until),
          until
        );
        scheduled += added?.length ?? 0;
      }
    } catch (error) {
      logError(
        `the maintenance series due were not scheduled: ${reasonOf(error)}`
      );
    }
    // What the pass knew moved on, or was stale: read it now, not every tick.
    await read();
    if (scheduled > 0) {
      await options.bump();
    }
  }

  /** Since when each monitor these windows covered was covered without a break: windows before them that ran into them count too. */
  async function coveredSince(
    ended: readonly MaintenanceWindow[],
    now: number
  ): Promise<Map<string, number>> {
    const since = new Map<string, number>();
    try {
      let from = Number.POSITIVE_INFINITY;
      let first = Math.min(...ended.map(({ startsAt }) => startsAt));
      let run: MaintenanceWindow[] = [];
      while (first < from) {
        from = first;
        // biome-ignore lint/performance/noAwaitInLoops: each read may show an earlier window that ran into these
        run = await storage.maintenance.since(from - 1);
        first = Math.min(from, ...run.map(({ startsAt }) => startsAt));
      }
      const spans = coveredSpans(run, components, now);
      for (const [id, own] of coveredSpans(ended, components, now)) {
        let start = Math.min(...own.map((span) => span.from));
        for (const span of (spans.get(id) ?? []).toSorted(
          (a, b) => b.to - a.to
        )) {
          if (span.to >= start) {
            start = Math.min(start, span.from);
          }
        }
        since.set(id, start);
      }
    } catch (error) {
      logError(
        `when the maintenance windows just over began could not be read: ${reasonOf(error)}`
      );
    }
    return since;
  }

  async function move(now: number): Promise<void> {
    let moved: MaintenanceWindow[];
    try {
      moved = await storage.maintenance.advance(now);
    } catch (error) {
      logError(
        `the maintenance windows due were not moved: ${reasonOf(error)}`
      );
      return;
    }
    if (moved.length === 0) {
      // What the pass knew was stale (a write it has not read yet): read it now, not every tick.
      await read();
      return;
    }
    const byId = new Map(windows.map((window) => [window.id, window]));
    for (const window of moved) {
      byId.set(window.id, window);
    }
    const before = covered;
    const next = know([...byId.values()]);
    // A monitor a window starts covering is covered at once; one a window stops covering stays so until it is handed on, so a check settling meanwhile is held for the notification at the end.
    covered = new Set([...before, ...next]);
    await options.bump();
    for (const window of moved) {
      options.onMoved?.(window);
    }
    const uncovered = [...before].filter((id) => !next.has(id));
    const since: ReadonlyMap<string, number> =
      uncovered.length > 0
        ? await coveredSince(
            moved.filter(({ stage }) => stage === "completed"),
            now
          )
        : new Map();
    covered = next;
    if (uncovered.length > 0) {
      await options.onUncovered(uncovered, now, since);
    }
  }

  return {
    covers: (monitorId) => covered.has(monitorId),
    idle: async () => {
      await moving;
    },
    read,
    run: async (now) => {
      // No edge before the first read, and none once every window completed and no series is left.
      const due = (at: number | undefined) => at !== undefined && now >= at;
      if (!(due(edge) || due(seriesEdge)) || options.isStopped()) {
        return;
      }
      const current = (async () => {
        if (due(seriesEdge)) {
          await schedule(now);
        }
        if (due(edge)) {
          await move(now);
        }
      })().finally(() => {
        if (moving === current) {
          moving = undefined;
        }
      });
      moving = current;
      await current;
    },
  };
}
