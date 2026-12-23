/**
 * What a bar reads of each monitor (CONTEXT.md "Day bar"): its observed
 * time, its outages, the spans windows covered it and its response times,
 * by UTC day, from its daily rollups where a day is sealed and its checks
 * after. The component bars and the monitors list read it the same way.
 * Throws what the storage throws, except that a monitor's own days read a
 * record this version cannot read as none.
 */
import { gapLimitsOf } from "@/server/checks/heartbeat.ts";
import { readClock } from "@/server/settings/clock.ts";
import {
  type ComponentLinks,
  coveredSpans,
  coveredWhenSealed,
  runningPause,
  type WindowReach,
} from "@/server/status/maintenance.ts";
import {
  type BarDay,
  componentDays,
  dayDetails,
  type MonitorHistory,
  observedByDay,
  observedInPart,
  observedStretches,
  type ResponseDay,
} from "@/server/status/uptime.ts";
import type { DayTally } from "@/server/storage/checks.ts";
import { ComponentShapeError } from "@/server/storage/components.ts";
import { MaintenanceShapeError } from "@/server/storage/maintenance.ts";
import { OutageShapeError } from "@/server/storage/outages.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { utcDayStart } from "@/shared/domain/retention.ts";
import {
  displayedUptime,
  type GapLimits,
  type Span,
} from "@/shared/domain/uptime.ts";
import type { StoredMonitor } from "@/shared/schemas/monitor.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import type { OverviewDay } from "@/shared/schemas/overview.ts";
import type { Rollup } from "@/shared/schemas/rollup.ts";

const dayMs = 86_400_000;

/** One monitor's history and response times for a bar. */
export interface MonitorDays {
  /** The time its checks were degraded by UTC day start: the day's observed time scaled by the share of its checks that were degraded, an estimate. */
  readonly degraded: ReadonlyMap<number, number>;
  readonly history: MonitorHistory;
  /** Its outages still open or ended after `from`, newest first. */
  readonly outages: readonly Outage[];
  /** Response times by UTC day start. */
  readonly response: ReadonlyMap<number, ResponseDay>;
}

/** The starts of the UTC days a span touches. */
function daysTouched({ from, to }: Span): number[] {
  const days: number[] = [];
  for (let day = utcDayStart(from); day < to; day += dayMs) {
    days.push(day);
  }
  return days;
}

/** Each monitor's days from `from`, a UTC day start, to `now`, by monitor id. */
export async function readMonitorHistories(
  storage: Pick<Storage, "checks" | "outages" | "settings">,
  monitors: readonly StoredMonitor[],
  options: {
    readonly from: number;
    /** Every component's links, since a window on one covers its monitors wherever else they are linked. */
    readonly links: readonly ComponentLinks[];
    readonly now: number;
    /** The windows that started and ended after `from`. */
    readonly windows: readonly WindowReach[];
  }
): Promise<Map<string, MonitorDays>> {
  const { from, links, now, windows } = options;
  const covered = coveredSpans(windows, links, now);
  const ids = monitors.map((monitor) => monitor.id);
  // Every monitor in one read of each kind: a remote database charges a round trip per read.
  const [{ timeZone }, unsealed, rollups, outages] = await Promise.all([
    readClock(storage),
    storage.checks.unsealed(utcDayStart(now)),
    storage.checks.rollupsOf(ids, "day", from, now),
    storage.outages.since(ids, from),
  ]);
  // A closed day no pass could seal stays in the head; its monitor's checks are read from there on.
  const firstUnsealed = new Map<string, number>();
  for (const each of unsealed) {
    firstUnsealed.set(
      each.monitorId,
      Math.min(firstUnsealed.get(each.monitorId) ?? each.day, each.day)
    );
  }
  const limits = new Map<string, GapLimits>();
  const coverageFroms = new Map<string, number>();
  for (const monitor of monitors) {
    const lastSealed = rollups.get(monitor.id)?.at(-1)?.at;
    limits.set(monitor.id, gapLimitsOf(monitor, timeZone));
    // The checks take over the day after the last sealed one, or at a closed day left unsealed; a check
    // just before covers its start. With no sealed day left, a kept newest check is no history.
    coverageFroms.set(
      monitor.id,
      Math.max(
        from,
        Math.min(
          lastSealed === undefined ? utcDayStart(now) : lastSealed + dayMs,
          firstUnsealed.get(monitor.id) ?? Number.POSITIVE_INFINITY
        )
      )
    );
  }
  const partial = new Map(
    monitors.flatMap(({ id }) => {
      const touched = new Set(
        (outages.get(id) ?? []).flatMap(({ endedAt = now, startedAt }) =>
          daysTouched({ from: Math.max(startedAt, from), to: endedAt })
        )
      );
      const days = (rollups.get(id) ?? [])
        .filter((day) => observedInPart(day) && touched.has(day.at))
        .map(({ at }) => at);
      return days.length > 0 ? [[id, days] as const] : [];
    })
  );
  const hours = await storage.checks.hoursOfDays(partial);
  const summaries = await storage.checks.summaries(
    new Map(
      monitors.map((monitor) => [
        monitor.id,
        {
          from: coverageFroms.get(monitor.id) ?? from,
          gapLimits: limits.get(monitor.id) ?? [],
        },
      ])
    ),
    now
  );
  const read = new Map<string, MonitorDays>();
  for (const monitor of monitors) {
    const coverageFrom = coverageFroms.get(monitor.id) ?? from;
    const days = rollups.get(monitor.id) ?? [];
    const summary = summaries.get(monitor.id);
    const hoursOf = hours.get(monitor.id) ?? [];
    const excluded = coveredWhenSealed({
      days: days.filter(({ at }) => at < coverageFrom),
      hours: hoursOf,
      linked: covered.get(monitor.id) ?? [],
      now,
      windows,
    });
    const outagesOf = outages.get(monitor.id) ?? [];
    const observed = observedStretches({
      coverage: summary?.coverage,
      coverageFrom,
      days,
      excluded: [...excluded, ...runningPause(monitor, now)],
      from,
      gapLimits: limits.get(monitor.id) ?? [],
      hours: hoursOf,
      now,
      outages: outagesOf,
    });
    const daily = dailyOf(
      days,
      summary?.days,
      coverageFrom,
      observedByDay(observed)
    );
    read.set(monitor.id, {
      degraded: daily.degraded,
      history: { covered: excluded, observed, outages: outagesOf },
      outages: outagesOf,
      // A heartbeat's time is its job's run, not a response.
      response:
        monitor.config.type === "heartbeat" ? new Map() : daily.response,
    });
  }
  return read;
}

/** A monitor's mean response time and its degraded time by UTC day start: from its daily rollups before `coverageFrom`, from its checks' day tallies after. */
function dailyOf(
  days: readonly Rollup[],
  tallies: ReadonlyMap<number, DayTally> | undefined,
  coverageFrom: number,
  observed: ReadonlyMap<number, number>
): {
  degraded: Map<number, number>;
  response: Map<number, ResponseDay>;
} {
  const response = new Map<number, ResponseDay>();
  const degraded = new Map<number, number>();
  for (const each of days) {
    if (each.at >= coverageFrom) {
      continue;
    }
    if (each.averageMs !== undefined) {
      response.set(each.at, {
        averageMs: each.averageMs,
        timed: each.checks - each.failed,
      });
    }
    if (each.degraded > 0) {
      degraded.set(
        each.at,
        Math.round((each.observedMs * each.degraded) / each.checks)
      );
    }
  }
  for (const [at, tally] of tallies ?? []) {
    if (tally.timed > 0) {
      response.set(at, {
        averageMs: tally.totalMs / tally.timed,
        timed: tally.checks - tally.down,
      });
    }
    if (tally.degraded > 0) {
      degraded.set(
        at,
        Math.round(((observed.get(at) ?? 0) * tally.degraded) / tally.checks)
      );
    }
  }
  return { degraded, response };
}

type DaysStorage = Pick<
  Storage,
  "checks" | "components" | "maintenance" | "outages" | "settings"
>;

/** Each monitor's own days over the last `days` UTC days, today included, by monitor id: its outages over its observed time, a window's time out of both, and the windows that covered it named. The bars are a view on the side, so a record this version cannot read leaves every monitor with none; any other failure stands. */
export function readMonitorDays(
  storage: DaysStorage,
  monitors: readonly StoredMonitor[],
  options: { readonly days: number; readonly now: number }
): Promise<Map<string, BarDay[]>> {
  return readDays(storage, monitors, options).catch((error: unknown) => {
    if (
      error instanceof MaintenanceShapeError ||
      error instanceof ComponentShapeError ||
      error instanceof OutageShapeError
    ) {
      return new Map<string, BarDay[]>();
    }
    throw error;
  });
}

async function readDays(
  storage: DaysStorage,
  monitors: readonly StoredMonitor[],
  options: { readonly days: number; readonly now: number }
): Promise<Map<string, BarDay[]>> {
  const { now } = options;
  const from = utcDayStart(now) - (options.days - 1) * dayMs;
  const [windows, links] = await Promise.all([
    storage.maintenance.since(from),
    storage.components.list(),
  ]);
  const read = await readMonitorHistories(storage, monitors, {
    from,
    links,
    now,
    windows,
  });
  return new Map(
    monitors.map((monitor) => {
      const own = read.get(monitor.id);
      // A window covers a monitor through a component linked to it, as its reach reads the links.
      const through = new Set(
        links
          .filter((each) => each.monitorIds.includes(monitor.id))
          .map((each) => each.id)
      );
      const maintenance = windows
        .filter((each) => each.componentIds.some((id) => through.has(id)))
        .map(({ endsAt, id, startsAt, title }) => ({
          endedAt: endsAt,
          id,
          startedAt: startsAt,
          title,
        }));
      const details = dayDetails({
        from,
        notices: { incidents: [], maintenance },
        now,
        response: own ? [own.response] : [],
      });
      const days = componentDays({
        createdAt: monitor.createdAt,
        from,
        incidents: [],
        maintenance: [],
        monitors: own ? [own.history] : [],
        now,
      });
      // The two lay out the same days, so each finds its detail.
      return [
        monitor.id,
        days.flatMap((each, index) => {
          const detail = details[index];
          return detail ? [{ ...each, ...detail }] : [];
        }),
      ];
    })
  );
}

/** A bar day as a document carries it: its date, its parts, its uptime and its notices. */
export function dayView(day: BarDay): OverviewDay {
  return {
    date: new Date(day.day).toISOString().slice(0, 10),
    downtimeMs: day.downtimeMs,
    incidents: [...day.incidents],
    maintenance: [...day.maintenance],
    observedMs: day.observedMs,
    responseMs: day.responseMs ?? null,
    uptime: displayedUptime(day) ?? null,
  };
}
