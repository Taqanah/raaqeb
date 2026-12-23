/**
 * A component's uptime and its day bar (CONTEXT.md "Component", "Day
 * bar"): per UTC day, the union of its linked monitors'
 * outage time and the time incidents held it at partial or major outage, over its
 * observed time. A day's observed time is the largest of its linked
 * monitors' that day, so a paused day is no data (scenario 4), and the
 * union of their observed time is never over-counted: the figure can read
 * lower than the truth, never higher. An incident's time is observed, since
 * someone declared it. An unlinked component counts every day since it was
 * created. A maintenance window's time is neither
 * observed time nor downtime: its component's windows are cut out of the
 * day, and a covered monitor's outages lose the time windows covered it.
 * Different from a monitor's uptime (shared/domain/uptime.ts), which this
 * never mixes with. Pure: `now` and every record are parameters.
 */
import { grouped } from "@/shared/domain/grouped.ts";
import { incidentStart } from "@/shared/domain/incidents.ts";
import { utcDayStart } from "@/shared/domain/retention.ts";
import {
  byUtcDay,
  type CheckCoverage,
  daysObserved,
  type GapLimits,
  leastMs,
  type ObservedHour,
  type OutageSpan,
  observedDowntime,
  observedSpans,
  type Span,
  type Stretch,
  spansLength,
  takenMs,
  wholly,
  withOpenings,
  without,
} from "@/shared/domain/uptime.ts";
import type { Content } from "@/shared/schemas/content.ts";
import type { Incident } from "@/shared/schemas/incident.ts";
import { rollupSpanMs } from "@/shared/schemas/rollup.ts";
import type { StatusLevel } from "@/shared/schemas/status.ts";

const dayMs = 86_400_000;

/** One UTC day of a component: `1 - downtimeMs / observedMs` is its uptime; no observed time is no data. */
export interface ComponentDay {
  /** The day's start, UTC milliseconds. */
  readonly day: number;
  readonly downtimeMs: number;
  readonly observedMs: number;
}

/** A daily rollup as the bar reads it: its observed time only. */
export interface ObservedDay {
  /** The day's start, UTC milliseconds. */
  readonly at: number;
  readonly observedMs: number;
}

/** Whether an outage may have run through time the day was not observed for, so that its hours are needed to tell. */
export function observedInPart(day: ObservedDay): boolean {
  return day.observedMs > 0 && day.observedMs < dayMs;
}

/**
 * One monitor's observed time over `[from, now)`, oldest first and no stretch across a UTC midnight:
 * the checks' from `coverageFrom` on, and before it each day's rollup, or its hours where they are
 * given and still add up to it, which they do until the oldest are deleted.
 */
export function observedStretches(input: {
  readonly coverage: CheckCoverage | undefined;
  readonly coverageFrom: number;
  readonly days: readonly ObservedDay[];
  /** The spans windows covered the monitor (`coveredSpans`); sealed days left them out when they were sealed. */
  readonly excluded: readonly Span[];
  readonly from: number;
  readonly gapLimits: GapLimits;
  readonly hours: readonly ObservedHour[];
  readonly now: number;
  readonly outages: readonly OutageSpan[];
}): Stretch[] {
  const { coverage, coverageFrom, from, now } = input;
  const sealed = input.days.filter(({ at }) => at >= from && at < coverageFrom);
  const hoursOf = grouped(input.hours, ({ at }) => utcDayStart(at));
  const stretches = sealed.flatMap((day) => {
    const hours = hoursOf.get(day.at) ?? [];
    const whole = hours.reduce((sum, { observedMs }) => sum + observedMs, 0);
    return hours.length > 0 && whole === day.observedMs
      ? hours.map((hour) => ({ ...hour, length: rollupSpanMs.hour }))
      : [{ ...day, length: dayMs }];
  });
  const spans = observedSpans(
    coverage,
    { from: Math.max(from, coverageFrom), to: now },
    input.gapLimits,
    input.excluded
  );
  const days = new Set(sealed.map(({ at }) => at));
  return withOpenings(
    [
      ...stretches.map(({ at, length, observedMs }) => ({
        from: at,
        observedMs,
        to: at + length,
      })),
      ...wholly(byUtcDay(spans)),
    ].filter(({ observedMs }) => observedMs > 0),
    input.outages,
    input.excluded,
    (at) =>
      at >= from &&
      at < now &&
      (at < coverageFrom
        ? days.has(utcDayStart(at))
        : coverage !== undefined && at >= coverage.first)
  );
}

/** The observed time of the stretches by UTC day start. */
export function observedByDay(
  stretches: readonly Stretch[]
): Map<number, number> {
  const days = new Map<number, number>();
  for (const { from, observedMs } of stretches) {
    const day = utcDayStart(from);
    days.set(day, (days.get(day) ?? 0) + observedMs);
  }
  return days;
}

/** The levels a component is down at; degraded performance is not one. */
export const downLevels: ReadonlySet<StatusLevel> = new Set([
  "partial_outage",
  "major_outage",
]);

/**
 * An update's status holds until the next update, the first one's from when the problem began.
 * Resolving ends every hold, whatever status the operator keeps. Degraded performance is not downtime.
 */
export function incidentDowntime(
  incidents: readonly Incident[]
): Map<string, OutageSpan[]> {
  const spans = new Map<string, OutageSpan[]>();
  for (const incident of incidents) {
    const { updates } = incident;
    updates.forEach((update, index) => {
      const over = update.stage === "resolved";
      if (over && index > 0) {
        return;
      }
      const span = {
        endedAt: over ? incident.resolvedAt : updates[index + 1]?.createdAt,
        startedAt: index > 0 ? update.createdAt : incidentStart(incident),
      };
      for (const { componentId, status } of update.statuses) {
        if (downLevels.has(status)) {
          spans.set(componentId, [...(spans.get(componentId) ?? []), span]);
        }
      }
    });
  }
  return spans;
}

/** A linked monitor as the component's bar reads it. */
export interface MonitorHistory {
  /** The spans windows covered it (`coveredSpans`): its outages there are never downtime. */
  readonly covered: readonly Span[];
  /** Its observed time, oldest first (`observedStretches`). */
  readonly observed: readonly Stretch[];
  readonly outages: readonly OutageSpan[];
}

/** The component's days from `from`, a UTC day start, to today, oldest first; today's ends at `now`. */
export function componentDays(input: {
  /** When the component was created; an unlinked component's days start there. */
  readonly createdAt: number;
  readonly from: number;
  /** The spans incidents held it at partial or major outage (`incidentDowntime`); an open one runs to `now`. */
  readonly incidents: readonly OutageSpan[];
  /** The spans it was under maintenance (`maintenanceSpans`): neither observed time nor downtime. */
  readonly maintenance: readonly Span[];
  /** Its linked monitors; none for an unlinked component. */
  readonly monitors: readonly MonitorHistory[];
  readonly now: number;
  /** The days the figure these days join is observed on; their own when left out. */
  readonly observedOn?: ReadonlySet<number> | undefined;
}): ComponentDay[] {
  const {
    maintenance,
    now,
    observedOn = daysObserved(
      input.monitors.flatMap(({ observed }) => observed)
    ),
  } = input;
  const monitors = input.monitors.map(({ covered, observed, outages }) => ({
    observed: observedByDay(observed),
    taken: grouped(
      observedDowntime(
        outages,
        observed,
        covered,
        { from: input.from, to: now },
        observedOn
      ),
      ({ parts }) => utcDayStart(parts[0]?.from ?? now)
    ),
  }));
  const days: ComponentDay[] = [];
  for (let day = input.from; day < now; day += dayMs) {
    const span = { from: day, to: Math.min(day + dayMs, now) };
    // A window on the component is neither observed time nor downtime, whatever held it.
    const incidents = without(clipped(input.incidents, span), maintenance);
    const incidentMs = unionLength(incidents);
    const since = { from: Math.max(span.from, input.createdAt), to: span.to };
    const monitorsMs =
      monitors.length === 0
        ? Math.max(0, spansLength(without([since], maintenance)))
        : Math.max(0, ...monitors.map((m) => m.observed.get(day) ?? 0));
    const observedMs = Math.max(monitorsMs, incidentMs);
    // A covered monitor's outage is no downtime while a window covered it, on any component it drives; its windows hold every window on this component, since reach reads the same links.
    const taken = monitors.flatMap((monitor) => monitor.taken.get(day) ?? []);
    const down = Math.min(
      unionLength([...taken.flatMap(({ parts }) => parts), ...incidents]),
      // Less than the union where a rollup's hour was observed in part.
      takenMs(taken) + incidentMs
    );
    // The least an outage counts stands even on a day only another of the figure's monitors observed.
    const most = Math.max(observedMs, leastMs);
    days.push({ day, downtimeMs: Math.min(down, most), observedMs });
  }
  return days;
}

/** An incident or a maintenance window as a day of the bar names it. */
export interface DayNotice {
  readonly id: string;
  readonly title: Content;
}

/** A notice with the time it ran: an incident from its start to its resolution, a window from its start to its end; an open one runs on. */
export interface NoticeSpan extends DayNotice, OutageSpan {}

/** A monitor's response times on one UTC day: the mean of its up and degraded checks and how many it averages. */
export interface ResponseDay {
  readonly averageMs: number;
  readonly timed: number;
}

/** What a day of the bar shows beside its uptime. */
export interface DayDetail {
  /** The incidents that ran on the day, in the order given. */
  readonly incidents: readonly DayNotice[];
  /** The maintenance windows that ran on the day, in the order given. */
  readonly maintenance: readonly DayNotice[];
  /** The mean response time of the linked monitors' up and degraded checks that day, each check weighing the same, whole milliseconds; none without one. */
  readonly responseMs: number | undefined;
}

/** A day of a bar: its uptime's parts and what it shows beside them. */
export type BarDay = ComponentDay & DayDetail;

/** A component's day details from `from`, a UTC day start, to today, oldest first, as `componentDays` lays out its days. */
export function dayDetails(input: {
  readonly from: number;
  /** The incidents and the started maintenance windows that affect the component. */
  readonly notices: {
    readonly incidents: readonly NoticeSpan[];
    readonly maintenance: readonly NoticeSpan[];
  };
  readonly now: number;
  /** Each linked monitor's response times by UTC day start. */
  readonly response: readonly ReadonlyMap<number, ResponseDay>[];
}): DayDetail[] {
  const details: DayDetail[] = [];
  for (let day = input.from; day < input.now; day += dayMs) {
    const span = { from: day, to: day + dayMs };
    let totalMs = 0;
    let timed = 0;
    for (const monitor of input.response) {
      const each = monitor.get(day);
      if (each) {
        totalMs += each.averageMs * each.timed;
        timed += each.timed;
      }
    }
    details.push({
      incidents: ranOn(input.notices.incidents, span),
      maintenance: ranOn(input.notices.maintenance, span),
      responseMs: timed > 0 ? Math.round(totalMs / timed) : undefined,
    });
  }
  return details;
}

/** The notices that ran inside `span`; one that started and ended at once ran at its start. */
function ranOn(notices: readonly NoticeSpan[], span: Span): DayNotice[] {
  return notices
    .filter(
      (each) =>
        each.startedAt < span.to &&
        (each.startedAt >= span.from ||
          (each.endedAt ?? Number.POSITIVE_INFINITY) > span.from)
    )
    .map(({ id, title }) => ({ id, title }));
}

/** The parts of the spans inside `span`, which never ends past now, so an open one runs to its end. */
export function clipped(spans: readonly OutageSpan[], span: Span): Span[] {
  return spans
    .map((each) => ({
      from: Math.max(each.startedAt, span.from),
      to: Math.min(each.endedAt ?? span.to, span.to),
    }))
    .filter((each) => each.from < each.to);
}

/** The length of the union of the spans, overlaps counted once. */
export function unionLength(spans: readonly Span[]): number {
  let total = 0;
  let end = Number.NEGATIVE_INFINITY;
  for (const span of spans.toSorted((a, b) => a.from - b.from)) {
    const start = Math.max(span.from, end);
    if (span.to > start) {
      total += span.to - start;
      end = span.to;
    }
  }
  return total;
}
